package main

import (
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

type queueBacklogObservation struct {
	ObservedAt string                 `json:"observedAt"`
	Providers  []queuePipelineBacklog `json:"providers"`
}

type queuePipelineBacklog struct {
	Pipeline            string   `json:"pipeline"`
	OldestQueuedSeconds *float64 `json:"oldestQueuedSeconds"`
	ProviderWaitRuns    *uint64  `json:"providerWaitRuns"`
	// Absent from a Console that predates it (#4443).
	ReviewTurnWaitRuns *uint64 `json:"reviewTurnWaitRuns"`
	// Absent from a Console that predates them (#4533).
	OldestQueuedReviewSeconds     *float64 `json:"oldestQueuedReviewSeconds"`
	OldestQueuedBackgroundSeconds *float64 `json:"oldestQueuedBackgroundSeconds"`
}

// A single observation is published atomically. Missing data drops the
// series so an unavailable observation cannot look like an idle queue.
type queueBacklogCollector struct {
	snapshot atomic.Pointer[queueBacklogObservation]
}

var (
	queueBacklogMetrics          queueBacklogCollector
	queueBacklogAvailable        = prometheus.NewDesc("lcars_queue_backlog_read_available", "One when the executor has a valid backlog observation, zero when unavailable.", nil, nil)
	queueBacklogTimestamp        = prometheus.NewDesc("lcars_queue_backlog_observed_timestamp_seconds", "Console time of the durable queue backlog observation.", nil, nil)
	queueOldestSeconds           = prometheus.NewDesc("lcars_product_oldest_queued_seconds", "Oldest queued urgent or normal run age in seconds, excluding time in provider waits.", []string{"pipeline"}, nil)
	queueOldestReviewSeconds     = prometheus.NewDesc("lcars_product_oldest_queued_review_seconds", "Oldest queued code review age in seconds, by the rules of lcars_product_oldest_queued_seconds.", []string{"pipeline"}, nil)
	queueOldestBackgroundSeconds = prometheus.NewDesc("lcars_product_oldest_queued_background_seconds", "Oldest queued background run age in seconds. These wait behind ordinary CI by design.", []string{"pipeline"}, nil)
	queueProviderWaitRuns        = prometheus.NewDesc("lcars_product_provider_wait_runs", "Queued reviews deferred while every authorized provider is unavailable.", []string{"pipeline"}, nil)
	queueReviewTurnWaits         = prometheus.NewDesc("lcars_product_review_turn_wait_runs", "Queued reviews waiting for an active review to finish, on their provider or in total.", []string{"pipeline"}, nil)
)

func (m *queueBacklogCollector) record(snapshot *queueBacklogObservation, now time.Time) bool {
	if !validQueueBacklog(snapshot, now) {
		m.snapshot.Store(nil)
		return false
	}
	m.snapshot.Store(snapshot)
	return true
}

func validQueueBacklog(snapshot *queueBacklogObservation, now time.Time) bool {
	if snapshot == nil || (len(snapshot.Providers) != 5 && len(snapshot.Providers) != 6) {
		return false
	}
	if _, ok := observationTime(snapshot.ObservedAt, false, now); !ok {
		return false
	}
	seen := make(map[string]bool, len(snapshot.Providers))
	for _, provider := range snapshot.Providers {
		switch provider.Pipeline {
		case "agy", "claude", "codex", "opencode", "pi", "unknown":
		default:
			return false
		}
		if seen[provider.Pipeline] || provider.OldestQueuedSeconds == nil || *provider.OldestQueuedSeconds < 0 || provider.ProviderWaitRuns == nil {
			return false
		}
		seen[provider.Pipeline] = true
	}
	// Accept the previous Console schema during a rolling deployment.
	return len(seen) == 6 || !seen["pi"]
}

func (m *queueBacklogCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- queueBacklogAvailable
	ch <- queueBacklogTimestamp
	ch <- queueOldestSeconds
	ch <- queueOldestReviewSeconds
	ch <- queueOldestBackgroundSeconds
	ch <- queueProviderWaitRuns
	ch <- queueReviewTurnWaits
}

func (m *queueBacklogCollector) Collect(ch chan<- prometheus.Metric) {
	snapshot := m.snapshot.Load()
	if snapshot == nil {
		ch <- prometheus.MustNewConstMetric(queueBacklogAvailable, prometheus.GaugeValue, 0)
		return
	}
	ch <- prometheus.MustNewConstMetric(queueBacklogAvailable, prometheus.GaugeValue, 1)
	observedAt, _ := time.Parse(time.RFC3339Nano, snapshot.ObservedAt)
	ch <- prometheus.MustNewConstMetric(queueBacklogTimestamp, prometheus.GaugeValue, float64(observedAt.Unix()))
	for _, provider := range snapshot.Providers {
		ch <- prometheus.MustNewConstMetric(queueOldestSeconds, prometheus.GaugeValue, *provider.OldestQueuedSeconds, provider.Pipeline)
		ch <- prometheus.MustNewConstMetric(queueProviderWaitRuns, prometheus.GaugeValue, float64(*provider.ProviderWaitRuns), provider.Pipeline)
		if provider.OldestQueuedReviewSeconds != nil {
			ch <- prometheus.MustNewConstMetric(queueOldestReviewSeconds, prometheus.GaugeValue, *provider.OldestQueuedReviewSeconds, provider.Pipeline)
		}
		if provider.OldestQueuedBackgroundSeconds != nil {
			ch <- prometheus.MustNewConstMetric(queueOldestBackgroundSeconds, prometheus.GaugeValue, *provider.OldestQueuedBackgroundSeconds, provider.Pipeline)
		}
		if provider.ReviewTurnWaitRuns != nil {
			ch <- prometheus.MustNewConstMetric(queueReviewTurnWaits, prometheus.GaugeValue, float64(*provider.ReviewTurnWaitRuns), provider.Pipeline)
		}
	}
}
