package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

type queueTokenTransport func(*http.Request) (*http.Response, error)

func (f queueTokenTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestQueueClaimStatusCancelsActualTokenRefresh(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]string{"type": "service_account", "client_email": "fixture@example.invalid", "private_key_id": "fixture", "private_key": string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})), "token_uri": "https://fixture.invalid/token"})
	if err != nil {
		t.Fatal(err)
	}
	file := t.TempDir() + "/fixture.json"
	if err := os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	entered, exited := make(chan time.Time, 1), make(chan struct{}, 1)
	var requests atomic.Int32
	transport := queueTokenTransport(func(r *http.Request) (*http.Response, error) {
		if requests.Add(1) == 1 {
			token := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "." + base64.RawURLEncoding.EncodeToString([]byte(`{"exp":1}`)) + ".fixture"
			body, _ := json.Marshal(map[string]string{"id_token": token})
			return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(string(body))), Request: r}, nil
		}
		deadline, _ := r.Context().Deadline()
		entered <- deadline
		<-r.Context().Done()
		exited <- struct{}{}
		return nil, r.Context().Err()
	})
	// Preserve the supported injected transport and bound a client with no
	// timeout. Exercise the real JWT/refresh/cache entirely without network.
	client := &http.Client{Transport: transport}
	sourceCtx, stopSource := context.WithCancel(context.Background())
	defer stopSource()
	source, err := newDirectRunnerIDTokenSource(context.WithValue(sourceCtx, oauth2.HTTPClient, client), file, "agent-lcars-work")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	status := queueClaimStatus("https://status.invalid", func() (string, error) { return idTokenFromSource(source) })
	done := make(chan error, 1)
	go func() {
		_, err := status(ctx, "work:fixture/r1", "executor", queueClaimFingerprint("token"))
		done <- err
	}()
	select {
	case deadline := <-entered:
		if deadline.IsZero() || time.Until(deadline) > 10*time.Second {
			t.Fatal("actual refresh lacks its finite HTTP deadline")
		}
	case <-time.After(time.Second):
		t.Fatal("refresh fixture was not reached")
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled identity acquisition accepted")
		}
	case <-time.After(50 * time.Millisecond):
		t.Fatal("sweep waited for underlying refresh")
	}
	stopSource()
	select {
	case <-exited:
	case <-time.After(11 * time.Second):
		t.Fatal("underlying refresh outlived its ten-second HTTP bound")
	}
	if client.Timeout != 0 {
		t.Fatal("caller HTTP client was mutated")
	}
}

func TestQueueClaimTokenAcquisitionSharesOutstandingWork(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	var calls atomic.Int32
	acquire := queueClaimTokenAcquisition(func() (string, error) { calls.Add(1); close(started); <-release; return "fixture", nil })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := acquire(ctx); done <- err }()
	<-started
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled acquisition succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("cancellation waited for callback")
	}
	for range 25 {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { _, err := acquire(ctx); done <- err }()
		cancel()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatal("canceled sweep blocked")
		}
	}
	if calls.Load() != 1 {
		t.Fatal("canceled sweeps accumulated token callbacks")
	}
}

func TestNewDirectRunnerIDTokenSourceMintContract(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	saJSON, err := json.Marshal(map[string]string{
		"type":           "service_account",
		"client_email":   "fixture@example.invalid",
		"private_key_id": "fixture-key-id",
		"private_key":    string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
		"token_uri":      "https://fixture.invalid/token",
	})
	if err != nil {
		t.Fatal(err)
	}
	saFile := t.TempDir() + "/service-account.json"
	if err := os.WriteFile(saFile, saJSON, 0600); err != nil {
		t.Fatal(err)
	}

	t.Run("mints ID token with target_audience claim and caches valid token", func(t *testing.T) {
		var calls atomic.Int32
		var gotTargetAudience string
		var gotGrantType string
		futureExp := time.Now().Add(time.Hour).Unix()
		idTokenPayload, err := json.Marshal(map[string]int64{"exp": futureExp})
		if err != nil {
			t.Fatal(err)
		}
		wantToken := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "." + base64.RawURLEncoding.EncodeToString(idTokenPayload) + ".fixture"

		client := &http.Client{Transport: queueTokenTransport(func(r *http.Request) (*http.Response, error) {
			calls.Add(1)
			if err := r.ParseForm(); err != nil {
				return nil, err
			}
			gotGrantType = r.Form.Get("grant_type")
			parts := strings.Split(r.Form.Get("assertion"), ".")
			if len(parts) == 3 {
				claimBytes, decErr := base64.RawURLEncoding.DecodeString(parts[1])
				if decErr != nil {
					return nil, decErr
				}
				var claims map[string]any
				if unmarshalErr := json.Unmarshal(claimBytes, &claims); unmarshalErr != nil {
					return nil, unmarshalErr
				}
				if aud, ok := claims["target_audience"].(string); ok {
					gotTargetAudience = aud
				}
			}
			body, err := json.Marshal(map[string]string{"id_token": wantToken})
			if err != nil {
				return nil, err
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader(string(body))),
				Request:    r,
			}, nil
		})}

		ctx := context.WithValue(t.Context(), oauth2.HTTPClient, client)
		source, err := newDirectRunnerIDTokenSource(ctx, saFile, "agent-lcars-work")
		if err != nil {
			t.Fatalf("newDirectRunnerIDTokenSource error = %v", err)
		}
		got, err := idTokenFromSource(source)
		if err != nil {
			t.Fatalf("idTokenFromSource error = %v", err)
		}
		if got != wantToken {
			t.Fatalf("token = %q, want %q", got, wantToken)
		}
		if gotGrantType != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
			t.Fatalf("grant_type = %q, want jwt-bearer", gotGrantType)
		}
		if gotTargetAudience != "agent-lcars-work" {
			t.Fatalf("target_audience = %q, want agent-lcars-work", gotTargetAudience)
		}
		if calls.Load() != 1 {
			t.Fatalf("token endpoint calls = %d, want 1 (cached valid token)", calls.Load())
		}
	})

	t.Run("rejects empty audience", func(t *testing.T) {
		if _, err := newDirectRunnerIDTokenSource(t.Context(), saFile, ""); err == nil {
			t.Fatal("expected error for empty audience")
		}
	})

	t.Run("rejects non-service-account credentials", func(t *testing.T) {
		badFile := t.TempDir() + "/authorized-user.json"
		if err := os.WriteFile(badFile, []byte(`{"type":"authorized_user","client_id":"id","client_secret":"secret","refresh_token":"tok"}`), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := newDirectRunnerIDTokenSource(t.Context(), badFile, "agent-lcars-work"); err == nil {
			t.Fatal("expected error for non-service-account credentials")
		}
	})
}
