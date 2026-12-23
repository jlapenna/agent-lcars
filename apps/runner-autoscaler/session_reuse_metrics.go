package main

import (
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// Counts come from a single rolling hour, never accumulated across ticks.
type sessionReuseObservation struct {
	ObservedAt string               `json:"observedAt"`
	Providers  []sessionReuseCounts `json:"providers"`
}

type sessionReuseCounts struct {
	Pipeline       string  `json:"pipeline"`
	Eligible       *uint64 `json:"eligible"`
	Confirmed      *uint64 `json:"confirmed"`
	Failed         *uint64 `json:"failed"`
	Unconfirmed    *uint64 `json:"unconfirmed"`
	ExplicitFresh  *uint64 `json:"explicit_fresh"`
	AutomaticFresh *uint64 `json:"automatic_fresh"`
}

type sessionReuseCollector struct {
	snapshot atomic.Pointer[sessionReuseObservation]
}

var (
	sessionReuseMetrics sessionReuseCollector
	reuseAvailable      = prometheus.NewDesc("lcars_session_reuse_read_available", "One when the executor has a complete session reuse observation.", nil, nil)
	reuseTimestamp      = prometheus.NewDesc("lcars_session_reuse_observed_timestamp_seconds", "Console time of the rolling session reuse observation.", nil, nil)
	reuseEligible       = prometheus.NewDesc("lcars_product_session_eligible_window", "Settled issue follow-ups eligible for automatic session reuse during the rolling hour.", []string{"pipeline"}, nil)
	reuseOutcomes       = prometheus.NewDesc("lcars_product_session_reuse_window", "Session outcomes of settled issue follow-ups during the rolling hour.", []string{"pipeline", "outcome"}, nil)
)

func (m *sessionReuseCollector) record(s *sessionReuseObservation, now time.Time) bool {
	if !validSessionReuse(s, now) {
		m.snapshot.Store(nil)
		return false
	}
	m.snapshot.Store(s)
	return true
}

func validSessionReuse(s *sessionReuseObservation, now time.Time) bool {
	if s == nil {
		return false
	}
	if _, ok := observationTime(s.ObservedAt, false, now); !ok {
		return false
	}
	remaining := map[string]bool{"claude": true, "codex": true, "opencode": true, "agy": true, "pi": true, "unknown": true}
	for _, p := range s.Providers {
		if !remaining[p.Pipeline] || p.Eligible == nil || p.Confirmed == nil || p.Failed == nil || p.Unconfirmed == nil || p.AutomaticFresh == nil || p.ExplicitFresh == nil {
			return false
		}
		delete(remaining, p.Pipeline)
	}
	return len(remaining) == 0
}

func (m *sessionReuseCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- reuseAvailable
	ch <- reuseTimestamp
	ch <- reuseEligible
	ch <- reuseOutcomes
}

func (m *sessionReuseCollector) Collect(ch chan<- prometheus.Metric) {
	s := m.snapshot.Load()
	if s == nil {
		ch <- prometheus.MustNewConstMetric(reuseAvailable, prometheus.GaugeValue, 0)
		return
	}
	at, _ := time.Parse(time.RFC3339Nano, s.ObservedAt)
	ch <- prometheus.MustNewConstMetric(reuseAvailable, prometheus.GaugeValue, 1)
	ch <- prometheus.MustNewConstMetric(reuseTimestamp, prometheus.GaugeValue, float64(at.Unix()))
	for _, p := range s.Providers {
		ch <- prometheus.MustNewConstMetric(reuseEligible, prometheus.GaugeValue, float64(*p.Eligible), p.Pipeline)
		for outcome, count := range map[string]*uint64{"confirmed": p.Confirmed, "failed": p.Failed, "unconfirmed": p.Unconfirmed, "automatic_fresh": p.AutomaticFresh, "explicit_fresh": p.ExplicitFresh} {
			ch <- prometheus.MustNewConstMetric(reuseOutcomes, prometheus.GaugeValue, float64(*count), p.Pipeline, outcome)
		}
	}
}
