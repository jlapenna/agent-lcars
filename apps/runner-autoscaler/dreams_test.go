package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"
)

func TestScheduledDreamReadiness(t *testing.T) {
	for _, tc := range []struct {
		sample string
		hold   bool
	}{
		{`{"value":[1,"1"]}`, false},
		{`{"value":[1,"0"]}`, true},
		{"", true},
		{"null", true},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/probe" {
				if r.Header.Get("Authorization") != "" {
					t.Error("leaked work token")
				}
				fmt.Fprintf(w, `{"status":"success","data":{"result":[%s]}}`, tc.sample)
				return
			}
			if held := r.Header.Get("X-LCARS-Defer-Scheduled-Dreams") == "true"; held != tc.hold {
				t.Errorf("held=%v for %q", held, tc.sample)
			}
			w.WriteHeader(http.StatusNoContent)
		}))
		_, err := pollOnceWithOutcome(queueExecutorConfig{consoleURL: server.URL, dreamReadinessURL: server.URL + "/probe", idToken: func() (string, error) { return "token", nil }, reserve: reserveFor(nil)})
		server.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
}
func TestDreamObservations(t *testing.T) {
	defer recordDreams(nil)
	at := "2026-01-01T00:00:00Z"
	recordDreams([]dreamSuccess{{"owner/repo", &at}, {"owner/idle", nil}})
	if testutil.ToFloat64(dreamLastSuccess.WithLabelValues("owner/repo")) != 1767225600 || testutil.CollectAndCount(dreamLastSuccess) != 2 {
		t.Fatal("missing success or idle")
	}
	recordDreams(nil)
	if testutil.ToFloat64(dreamObserved) != 0 || testutil.CollectAndCount(dreamLastSuccess) != 0 {
		t.Fatal("stale observation")
	}
}
