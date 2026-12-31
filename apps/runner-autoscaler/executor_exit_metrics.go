package main

import (
	"encoding/json"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

type executorExitObservation struct {
	ObservedAt    string               `json:"observedAt"`
	WindowSeconds uint64               `json:"windowSeconds"`
	Providers     []executorExitCounts `json:"providers"`
}

type executorExitCounts struct {
	Pipeline string  `json:"pipeline"`
	Terminal *uint64 `json:"terminal"`
	Observed *uint64 `json:"observed"`
	Unknown  *uint64 `json:"unknown"`
}

type executorExitCollector struct {
	snapshot atomic.Pointer[executorExitObservation]
}

var (
	executorExitMetrics executorExitCollector
	exitAvailable       = prometheus.NewDesc("lcars_executor_exit_read_available", "One when a valid bounded executor-exit observation is available.", nil, nil)
	exitTimestamp       = prometheus.NewDesc("lcars_executor_exit_observed_timestamp_seconds", "Console time of the terminal-hour executor-exit observation.", nil, nil)
	exitCandidates      = prometheus.NewDesc("lcars_product_executor_exit_candidates_window", "Run identities in the known terminal-hour cohort used for executor-exit observation coverage.", []string{"pipeline"}, nil)
	exitObserved        = prometheus.NewDesc("lcars_product_executor_exit_observed_window", "Terminal-hour run identities with ordered authenticated provider-start and executor-exit observations; not CPU time or exact process end.", []string{"pipeline"}, nil)
	exitUnknown         = prometheus.NewDesc("lcars_product_measurement_unknown_window", "Rolling-hour run identities whose named measurement is unavailable.", []string{"pipeline", "measurement"}, nil)
)

// Decode optional telemetry independently: malformed observations cannot turn
// an otherwise successful maintenance reply into a failed scheduling tick.
func (m *executorExitCollector) record(raw json.RawMessage, now time.Time) bool {
	var observation *executorExitObservation
	if err := json.Unmarshal(raw, &observation); err != nil || !validExecutorExits(observation, now) {
		m.snapshot.Store(nil)
		return false
	}
	m.snapshot.Store(observation)
	return true
}

func validExecutorExits(s *executorExitObservation, now time.Time) bool {
	if s == nil || s.WindowSeconds != 3600 {
		return false
	}
	if _, ok := observationTime(s.ObservedAt, false, now); !ok {
		return false
	}
	remaining := map[string]bool{"claude": true, "codex": true, "opencode": true, "agy": true, "pi": true, "unknown": true}
	var total uint64
	for _, row := range s.Providers {
		if !remaining[row.Pipeline] || row.Terminal == nil || row.Observed == nil || row.Unknown == nil {
			return false
		}
		if *row.Terminal > 1000 || *row.Observed > *row.Terminal || *row.Unknown != *row.Terminal-*row.Observed {
			return false
		}
		total += *row.Terminal
		delete(remaining, row.Pipeline)
	}
	return len(remaining) == 0 && total <= 1000
}

func (m *executorExitCollector) Describe(ch chan<- *prometheus.Desc) {
	for _, desc := range []*prometheus.Desc{exitAvailable, exitTimestamp, exitCandidates, exitObserved, exitUnknown} {
		ch <- desc
	}
}

func (m *executorExitCollector) Collect(ch chan<- prometheus.Metric) {
	s := m.snapshot.Load()
	if s == nil {
		ch <- prometheus.MustNewConstMetric(exitAvailable, prometheus.GaugeValue, 0)
		return
	}
	ch <- prometheus.MustNewConstMetric(exitAvailable, prometheus.GaugeValue, 1)
	at, _ := time.Parse(time.RFC3339Nano, s.ObservedAt)
	ch <- prometheus.MustNewConstMetric(exitTimestamp, prometheus.GaugeValue, float64(at.Unix()))
	for _, row := range s.Providers {
		ch <- prometheus.MustNewConstMetric(exitCandidates, prometheus.GaugeValue, float64(*row.Terminal), row.Pipeline)
		ch <- prometheus.MustNewConstMetric(exitObserved, prometheus.GaugeValue, float64(*row.Observed), row.Pipeline)
		ch <- prometheus.MustNewConstMetric(exitUnknown, prometheus.GaugeValue, float64(*row.Unknown), row.Pipeline, "executor_exit")
	}
}
