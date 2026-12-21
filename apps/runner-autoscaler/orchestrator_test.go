package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"
)

func TestAwaitKubernetesQueueRetriesUntilPreflightPasses(t *testing.T) {
	want := &kubernetesQueue{}
	attempts := 0
	got, err := awaitKubernetesQueue(context.Background(), func(context.Context) (*kubernetesQueue, error) {
		attempts++
		if attempts < 3 {
			return nil, errors.New("dial tcp: connect: no route to host")
		}
		return want, nil
	}, time.Millisecond, 2*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("awaitKubernetesQueue() error = %v", err)
	}
	if got != want {
		t.Fatalf("awaitKubernetesQueue() = %p, want %p", got, want)
	}
	if attempts != 3 {
		t.Fatalf("attempts = %d, want 3", attempts)
	}
}

func TestAwaitKubernetesQueueStopsWithContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	attempts := 0
	_, err := awaitKubernetesQueue(ctx, func(context.Context) (*kubernetesQueue, error) {
		attempts++
		cancel()
		return nil, errors.New("unreachable")
	}, time.Hour, time.Hour, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("awaitKubernetesQueue() error = %v, want context.Canceled", err)
	}
	if attempts != 1 {
		t.Fatalf("attempts = %d, want 1", attempts)
	}
}
