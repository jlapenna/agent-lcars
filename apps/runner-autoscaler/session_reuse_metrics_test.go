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

func TestSessionReuseFromMaintenance(t *testing.T) {
	var rows []string
	for _, pipeline := range []string{"claude", "codex", "opencode", "agy", "pi", "unknown"} {
		rows = append(rows, fmt.Sprintf(`{"pipeline":%q,"eligible":7,"confirmed":3,"failed":1,"unconfirmed":2,"automatic_fresh":1,"explicit_fresh":0}`, pipeline))
	}
	var reply maintenanceTickResponse
	raw := `{"sessionReuse":{"observedAt":"2026-12-23T14:00:00Z","providers":[` + strings.Join(rows, ",") + `]}}`
	if err := json.Unmarshal([]byte(raw), &reply); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 23, 14, 0, 0, 0, time.UTC)
	var collector sessionReuseCollector
	registry := prometheus.NewPedanticRegistry()
	registry.MustRegister(&collector)
	for _, change := range []func(*sessionReuseObservation){
		func(s *sessionReuseObservation) { s.Providers[0].Confirmed = nil },
		func(s *sessionReuseObservation) { s.Providers[0].Pipeline = "codex" },
		func(s *sessionReuseObservation) { s.Providers[0].Pipeline = "private/repo" },
		func(s *sessionReuseObservation) { s.Providers = s.Providers[:5] },
		func(s *sessionReuseObservation) { s.ObservedAt = "invalid" },
	} {
		if !collector.record(reply.SessionReuse, now) {
			t.Fatal("valid maintenance reply rejected")
		}
		if n, err := testutil.GatherAndCount(registry, "lcars_product_session_reuse_window"); err != nil || n != 30 {
			t.Fatalf("outcome series = %d, %v", n, err)
		}
		bad := *reply.SessionReuse
		bad.Providers = append([]sessionReuseCounts(nil), bad.Providers...)
		change(&bad)
		if collector.record(&bad, now) {
			t.Fatal("invalid observation accepted")
		}
		if n, err := testutil.GatherAndCount(registry); err != nil || n != 1 {
			t.Fatalf("unavailable series = %d, %v", n, err)
		}
	}
}
