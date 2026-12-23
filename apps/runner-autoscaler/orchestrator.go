package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"
)

// The Kubernetes preflight is retried, not attempted once: an API server that
// is briefly unreachable when the executor starts (a host reboot, a network
// blip) would otherwise leave it misconfigured, claiming nothing, until the
// next restart.
const (
	queuePreflightRetryMin = 10 * time.Second
	queuePreflightRetryMax = 2 * time.Minute
)

// awaitKubernetesQueue runs newQueue until its preflight passes, backing off
// from minDelay to maxDelay between attempts. It returns an error only when
// ctx ends first. The executor stays misconfigured, and QueueExecutorStalled
// fires, while every attempt fails.
func awaitKubernetesQueue(ctx context.Context, newQueue func(context.Context) (*kubernetesQueue, error), minDelay, maxDelay time.Duration, logger *slog.Logger) (*kubernetesQueue, error) {
	delay := minDelay
	for attempt := 1; ; attempt++ {
		queue, err := newQueue(ctx)
		if err == nil {
			if attempt > 1 {
				logger.Info("Queue executor Kubernetes preflight passed", slog.Int("attempt", attempt))
			}
			return queue, nil
		}
		logger.Error("Queue executor Kubernetes preflight failed; retrying",
			slog.Any("error", err), slog.Int("attempt", attempt), slog.Duration("retryIn", delay))
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
		delay = min(delay*2, maxDelay)
	}
}

// runOrchestrator runs the LCARS queue executor and schedule ticker -- the
// whole of this process's job since homelab#1623 Phase 3 retired the custom
// GitHub Actions scale-set runner management (every lane now runs on Actions
// Runner Controller). It starts the metrics/healthz server, launches the
// schedule ticker and the queue executor's poller, and then waits for
// shutdown. validateQueueExecutorEnvironment has already refused an
// unconfigured executor before this runs, so the only states here are
// misconfigured (a credential or token source failed, or the Kubernetes
// preflight has not passed yet; it is retried) and ready.
func runOrchestrator(ctx context.Context, cfg OrchestratorConfig) error {
	logger := slog.Default().With("component", "orchestrator")

	orchestratorSchedulerReady.Store(true)
	defer orchestratorSchedulerReady.Store(false)

	if _, err := startMetricsServer(ctx, cfg.Server.MetricsAddr, logger); err != nil {
		return fmt.Errorf("starting metrics server: %w", err)
	}

	statusPublisher, err := newConsoleStatusPublisher(ctx, logger)
	if err != nil {
		// Console observability is deliberately fail-soft: a bad/missing
		// telemetry credential must never keep an otherwise healthy queue
		// executor from claiming and launching direct runners.
		logger.Warn("Console status publication disabled; queue executor continues", slog.String("error", err.Error()))
		statusPublisher = noopConsoleStatusPublisher{}
	}
	defer func() { _ = statusPublisher.Close() }()

	queueStatus := newQueueExecutorStatusSource(logger.With("component", "queue-executor-status"))
	// Publish even while misconfigured: a v2 queue-executor snapshot says
	// explicitly that no direct worker is ready, rather than leaving a
	// consumer unable to distinguish that condition from a stale telemetry
	// writer.
	go runQueueExecutorStatusPublisher(ctx, statusPublisher, queueStatus)
	go runARCLaneStatusPublisher(ctx, statusPublisher, cfg.ARCLanes, logger)

	// Native work items: the durable queue executor claims and launches direct
	// runners, while the schedule ticker calls the Work API's schedule route.
	// Both use the same server-owned API and Google ID-token path, but the
	// server grants work.executor and work.cron independently.
	// These values are read once at startup: changing an
	// LCARS_QUEUE_*/LCARS_CONSOLE_URL/LCARS_WORK_AUDIENCE/LCARS_SCHEDULER_CREDENTIALS
	// value, or the kubernetes stanza, needs a full daemon restart.
	consoleURL := strings.TrimSpace(os.Getenv("LCARS_CONSOLE_URL"))
	keyPath := strings.TrimSpace(os.Getenv("GOOGLE_APPLICATION_CREDENTIALS"))
	// Do not advertise ready merely because the process configuration parses:
	// direct work cannot be claimed until the Kubernetes preflight below has
	// proven the worker credentials, account, and API grants.
	setQueueExecutorStartupState(queueExecutorStateMisconfigured)
	audience := queueExecutorAudience(os.Getenv("LCARS_WORK_AUDIENCE"))
	// Built once here, not per request: see newDirectRunnerIDTokenSource's
	// doc comment. A bad/missing key fails this the same way a bad
	// configuration fails startup elsewhere in this function -- loudly, at
	// startup, rather than silently every 15s.
	tokenSource, tokenErr := newDirectRunnerIDTokenSource(ctx, keyPath, audience)
	if !runsScheduleTicker(cfg) {
		logger.Info("Runtimes-only zone executor: schedule and maintenance ticker disabled")
	} else if schedulerTokenSource, schedulerTokenErr := newScheduleTickerIDTokenSource(ctx, keyPath, audience, tokenSource, tokenErr); schedulerTokenErr != nil {
		logger.Error("Schedule ticker misconfigured: could not build the schedule ID token source", slog.Any("error", schedulerTokenErr))
	} else {
		// Schedule ticking needs only the Console URL and its dedicated
		// scheduler Google key (LCARS_SCHEDULER_CREDENTIALS), with no cluster
		// access or provider credential. Keep it independent from direct-runner
		// launch preflight so a temporary cluster fault cannot couple the two
		// together: the server still safely owns schedule admission and queue
		// state. The API enforces the distinct work.cron grant.
		go runScheduleTicker(ctx, scheduleTickerConfig{
			dreamReadinessURL: os.Getenv("LCARS_DREAM_READINESS_URL"),
			consoleURL:        consoleURL,
			idToken: func() (string, error) {
				return idTokenFromSource(schedulerTokenSource)
			},
		}, logger.With("component", "schedule-ticker"))
	}
	if tokenErr != nil {
		logger.Error("Queue executor misconfigured: could not build the claim ID token source", slog.Any("error", tokenErr))
	} else {
		hostname, hostErr := os.Hostname()
		runnerName := queueExecutorRunnerName(hostname, hostErr)
		queue, err := awaitKubernetesQueue(ctx, func(ctx context.Context) (*kubernetesQueue, error) {
			return newKubernetesQueue(ctx, *cfg.Kubernetes, logger)
		}, queuePreflightRetryMin, queuePreflightRetryMax, logger)
		if err != nil {
			logger.Info("Queue executor stopped before its Kubernetes preflight passed", slog.Any("error", err))
		} else {
			// Set before any goroutine can read the Job inventory.
			queue.exits = newRunExitReporter(consoleURL, runnerName, func() (string, error) {
				return idTokenFromSource(tokenSource)
			}, logger.With("component", "run-exit-reporter"))
			queue.exits.sessions = newLostRunSessionEnder(statusPublisher, logger.With("component", "lost-run-sessions"))
			queue.reportStartupPlacement = queueStartupPlacementReporter(consoleURL, func() (string, error) { return idTokenFromSource(tokenSource) })
			queue.claimSettled = queueClaimStatus(consoleURL, func() (string, error) {
				return idTokenFromSource(tokenSource)
			})
			// Only now can an exit be recorded, so only now may a zero
			// streak read as idle rather than unknown.
			initRunExitMetrics(queue.declaredRuntimes())
			queueStatus.configureCapacity(queue.config.MaxConcurrent, queue.activeCount)
			// Only a writing publisher has somewhere to put the inventory.
			if hosts, ok := statusPublisher.(hostStatusPublisher); ok {
				go runHostStatusPublisher(ctx, hosts, queue.client, logger.With("component", "host-status"))
			}
			go queue.runPlacementObserver(ctx, queuePlacementReporter(consoleURL, func() (string, error) {
				return idTokenFromSource(tokenSource)
			}))
			setQueueExecutorStartupState(queueExecutorStateReady)
			queueStatus.ready.Store(true)
			go runQueueExecutorPoller(ctx, queueExecutorConfig{
				dreamReadinessURL: os.Getenv("LCARS_DREAM_READINESS_URL"),
				consoleURL:        consoleURL, runnerName: runnerName,
				idToken: func() (string, error) { return idTokenFromSource(tokenSource) },
				reserve: func() (*directRunnerReservation, error) { return queue.reserve(ctx) },
				recover: queue.recover,
			}, queueClaimPollInterval, logger)
		}
	}

	<-ctx.Done()
	logger.Info("Shutting down queue executor")
	return nil
}
