package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

func exitReply() string {
	var rows []string
	for _, pipeline := range []string{"claude", "codex", "opencode", "agy", "pi", "unknown"} {
		rows = append(rows, fmt.Sprintf(`{"pipeline":%q,"terminal":7,"observed":3,"unknown":4}`, pipeline))
	}
	return `{"observedAt":"2026-12-31T10:00:00Z","windowSeconds":3600,"providers":[` + strings.Join(rows, ",") + `]}`
}

func TestExecutorExitObservation(t *testing.T) {
	now := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)
	var collector executorExitCollector
	registry := prometheus.NewPedanticRegistry()
	registry.MustRegister(&collector)
	if !collector.record(json.RawMessage(exitReply()), now) {
		t.Fatal("valid observation rejected")
	}
	if n, err := testutil.GatherAndCount(registry); err != nil || n != 20 {
		t.Fatalf("series=%d, %v", n, err)
	}
	for _, raw := range []string{
		`null`, `{}`, `"wrong type"`, strings.Replace(exitReply(), `"unknown":4`, `"unknown":5`, 1),
		strings.Replace(exitReply(), `"pipeline":"agy"`, `"pipeline":"private/repo"`, 1),
		strings.Replace(exitReply(), `"pipeline":"agy"`, `"pipeline":"codex"`, 1),
		strings.Replace(exitReply(), `"observed":3`, `"observed":-1`, 1),
		strings.Replace(exitReply(), `"observed":3`, `"observed":null`, 1),
		strings.Replace(exitReply(), `"windowSeconds":3600`, `"windowSeconds":7200`, 1),
		strings.Replace(exitReply(), `10:00:00Z`, `10:00:31Z`, 1),
		strings.Replace(exitReply(), `"terminal":7`, `"terminal":1001`, 1),
	} {
		if !collector.record(json.RawMessage(exitReply()), now) {
			t.Fatal("valid reset rejected")
		}
		if collector.record(json.RawMessage(raw), now) {
			t.Fatalf("invalid observation accepted: %s", raw)
		}
		if n, err := testutil.GatherAndCount(registry); err != nil || n != 1 {
			t.Fatalf("unavailable series=%d, %v", n, err)
		}
	}
	if !collector.record(json.RawMessage(strings.NewReplacer(`"terminal":7`, `"terminal":0`, `"observed":3`, `"observed":0`, `"unknown":4`, `"unknown":0`).Replace(exitReply())), now) {
		t.Fatal("complete idle observation rejected")
	}
	if n, err := testutil.GatherAndCount(registry); err != nil || n != 20 {
		t.Fatalf("idle series=%d, %v", n, err)
	}
}

func TestMalformedExitObservationDoesNotFailMaintenanceReply(t *testing.T) {
	var reply maintenanceTickResponse
	if err := json.Unmarshal([]byte(`{"executionExits":{"providers":"bad"},"outboxProcessed":4}`), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.OutboxProcessed != 4 {
		t.Fatal("ordinary maintenance result lost")
	}
	var collector executorExitCollector
	if collector.record(reply.ExecutionExits, time.Now()) {
		t.Fatal("malformed observation accepted")
	}
}
