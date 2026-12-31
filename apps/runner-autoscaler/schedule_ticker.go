package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

// scheduleTickInterval keeps the native schedule cadence independent of
// GitHub's best-effort scheduler. The Work API determines whether a slot is
// due and mints deterministic item ids, so an autoscaler restart or a second
// healthy autoscaler can safely call it again.
//
// schedule-justification: the only clock for native schedule slots and run maintenance (expired leases become lost, the outbox drains); repeated ticks are idempotent.
const scheduleTickInterval = 5 * time.Minute

// scheduleTickResponseBodyLimit prevents an unexpected proxy or server
// response from making the daemon retain unbounded error data. The ticker
// reads the same bounded envelope for every status: a 200 schedule tick can
// still carry one or more per-schedule failures that need operations attention.
const scheduleTickResponseBodyLimit = 64 << 10

// scheduleTickFailureDetailsLimit bounds the structured failure evidence the
// daemon returns to its logger. It is independent from the response cap so a
// response containing many small per-schedule errors cannot make one ticker
// log entry disproportionately large.
const scheduleTickFailureDetailsLimit = 4 << 10

// scheduleTickResponse is deliberately only the part of the Work API reply
// the daemon needs to classify a tick. Schedule state stays owned by the API;
// this is not a local schedule model or a provider/repository policy.
type scheduleTickResponse struct {
	Errors *[]scheduleTickFailure `json:"errors"`
}

type scheduleTickFailure struct {
	ScheduleID string `json:"scheduleId"`
	Message    string `json:"message"`
}

type maintenanceTickResponse struct {
	ExecutionExits           json.RawMessage             `json:"executionExits"`
	DreamSuccesses           []dreamSuccess              `json:"dreamSuccesses"`
	SessionReuse             *sessionReuseObservation    `json:"sessionReuse"`
	JobCredentials           *jobCredentialObservation   `json:"jobCredentials"`
	RepositoryAgents         *repositoryAgentObservation `json:"repositoryAgents"`
	QueueBacklog             *queueBacklogObservation    `json:"queueBacklog"`
	Rerouted                 []json.RawMessage           `json:"rerouted"`
	Lost                     []string                    `json:"lost"`
	Dispatched               []string                    `json:"dispatched"`
	Reported                 []string                    `json:"reported"`
	OutboxProcessed          int                         `json:"outboxProcessed"`
	OutboxContinuationNeeded bool                        `json:"outboxContinuationNeeded"`
	OutboxDrainFailed        []struct {
		EntryID string `json:"entryId"`
		Error   string `json:"error"`
	} `json:"outboxDrainFailed"`
}

// scheduleTickerConfig is deliberately narrower than queueExecutorConfig:
// ticking schedules only needs the existing Work API URL and its Google ID
// token path. It neither claims a run nor knows any provider or repository.
type scheduleTickerConfig struct {
	dreamReadinessURL string
	consoleURL        string
	httpClient        *http.Client
	idToken           func() (string, error)
}

// schedulerCredentialsPath returns the configured Google service-account key
// file path for the schedule and maintenance ticker (#3217). Production grants
// work.cron exclusively to svc:job-scheduler, so LCARS_SCHEDULER_CREDENTIALS
// is required rather than falling back to GOOGLE_APPLICATION_CREDENTIALS.
func schedulerCredentialsPath() string {
	return strings.TrimSpace(os.Getenv("LCARS_SCHEDULER_CREDENTIALS"))
}

// newScheduleTickerIDTokenSource builds (or reuses when explicitly pointed at
// the same file) the ID token source for schedule and maintenance ticks. An
// unset or unreadable LCARS_SCHEDULER_CREDENTIALS fails closed rather than
// falling back to the executor identity.
func newScheduleTickerIDTokenSource(
	ctx context.Context,
	executorKeyPath string,
	audience string,
	executorSource oauth2.TokenSource,
	executorErr error,
) (oauth2.TokenSource, error) {
	schedulerPath := schedulerCredentialsPath()
	if schedulerPath == "" {
		return nil, fmt.Errorf("LCARS_SCHEDULER_CREDENTIALS is required for the schedule ticker")
	}
	if schedulerPath == strings.TrimSpace(executorKeyPath) {
		if executorErr != nil {
			return nil, executorErr
		}
		if executorSource != nil {
			return executorSource, nil
		}
	}
	return newDirectRunnerIDTokenSource(ctx, schedulerPath, audience)
}

// tickSchedulesOnce invokes the one server-owned schedule ingress route. The
// caller must hold work.cron; work.executor alone is intentionally rejected by
// the API, keeping the daemon's schedule authority separate from its ability
// to claim queued runs.
func tickSchedulesOnce(cfg scheduleTickerConfig) error {
	return postCronTick(cfg, "/api/work/v1/schedules/tick", func(body []byte) error {
		_, err := parseScheduleTickResponse(body)
		return err
	})
}

// tickMaintenanceOnce runs one server-owned maintenance tick. A 200 is a
// successful tick whatever its outboxDrainFailed carries: the Console owns
// outbox retry and dead-lettering, so an entry it keeps failing is its
// condition to retire, not this daemon's. The caller logs those entries.
func tickMaintenanceOnce(cfg scheduleTickerConfig) (maintenanceTickResponse, error) {
	var result maintenanceTickResponse
	err := postCronTick(cfg, "/api/work/v1/maintenance/tick", func(body []byte) error {
		if err := json.Unmarshal(body, &result); err != nil {
			return fmt.Errorf("decoding maintenance tick response: %w", err)
		}
		if result.OutboxProcessed < 0 {
			return fmt.Errorf("decoding maintenance tick response: invalid outboxProcessed")
		}
		return nil
	})
	return result, err
}

func postCronTick(cfg scheduleTickerConfig, path string, validate func([]byte) error) error {
	client := cfg.httpClient
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}
	token, err := cfg.idToken()
	if err != nil {
		return fmt.Errorf("minting schedule tick id token: %w", err)
	}
	req, err := http.NewRequest(
		http.MethodPost,
		strings.TrimRight(cfg.consoleURL, "/")+path,
		bytes.NewReader([]byte("{}")),
	)
	if err != nil {
		return fmt.Errorf("building schedule tick request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	if path == "/api/work/v1/maintenance/tick" && cfg.dreamReadinessURL != "" && !dreamsReady(cfg.dreamReadinessURL) {
		req.Header.Set("X-LCARS-Defer-Scheduled-Dreams", "true")
	}

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("schedule tick request: %w", err)
	}
	defer resp.Body.Close()
	body, err := readBoundedScheduleTickResponse(resp.Body)
	if err != nil {
		return fmt.Errorf("reading schedule tick response: %w", err)
	}
	if resp.StatusCode == http.StatusOK {
		if err := validate(body); err != nil {
			return err
		}
		if path == "/api/work/v1/schedules/tick" {
			result, _ := parseScheduleTickResponse(body)
			if len(*result.Errors) > 0 {
				return fmt.Errorf(
					"schedule tick completed with %d per-schedule errors: %s",
					len(*result.Errors),
					scheduleTickFailureDetails(*result.Errors),
				)
			}
		}
		return nil
	}
	return fmt.Errorf("schedule tick returned %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
}

func readBoundedScheduleTickResponse(body io.Reader) ([]byte, error) {
	response, err := io.ReadAll(io.LimitReader(body, scheduleTickResponseBodyLimit+1))
	if err != nil {
		return nil, err
	}
	if len(response) > scheduleTickResponseBodyLimit {
		return nil, fmt.Errorf("response exceeds %d-byte limit", scheduleTickResponseBodyLimit)
	}
	return response, nil
}

func parseScheduleTickResponse(body []byte) (scheduleTickResponse, error) {
	var result scheduleTickResponse
	if err := json.Unmarshal(body, &result); err != nil {
		return scheduleTickResponse{}, fmt.Errorf("decoding schedule tick response: %w", err)
	}
	if result.Errors == nil {
		return scheduleTickResponse{}, fmt.Errorf("decoding schedule tick response: missing errors array")
	}
	return result, nil
}

func scheduleTickFailureDetails(failures []scheduleTickFailure) string {
	var details strings.Builder
	for i, failure := range failures {
		if i > 0 {
			details.WriteString("; ")
		}
		entry := fmt.Sprintf("scheduleId=%q message=%q", failure.ScheduleID, failure.Message)
		remaining := scheduleTickFailureDetailsLimit - details.Len()
		if remaining <= 0 {
			break
		}
		if len(entry) > remaining {
			details.WriteString(entry[:remaining])
			break
		}
		details.WriteString(entry)
	}
	return details.String()
}

// runScheduleTicker makes one tick at startup to recover the latest due slot
// after a daemon restart, then continues at the documented five-minute
// cadence. Errors are level-triggered: a transient failure never stops later
// ticks, and the bounded metric makes the failure visible to the operations
// consumer.
func runScheduleTicker(ctx context.Context, cfg scheduleTickerConfig, logger *slog.Logger) {
	registerMaintenanceObservationMetrics()
	tick := func() {
		if err := tickSchedulesOnce(cfg); err != nil {
			recordScheduleTick(false)
			logger.Warn("schedule tick failed", slog.String("error", err.Error()))
		} else {
			recordScheduleTick(true)
		}
		result, err := tickMaintenanceOnce(cfg)
		if err != nil {
			credentialMetrics.record(nil, time.Now())
			recordDreams(nil)
			repositoryAgentsMetrics.record(nil, time.Now())
			queueBacklogMetrics.record(nil, time.Now())
			sessionReuseMetrics.record(nil, time.Now())
			executorExitMetrics.record(nil, time.Now())
			recordMaintenanceTick(false)
			logger.Warn("maintenance tick failed", slog.String("error", err.Error()))
			return
		}
		recordDreams(result.DreamSuccesses)
		credentialState := "unknown"
		if !credentialMetrics.record(result.JobCredentials, time.Now()) {
			logger.Warn("job credential observation unavailable")
		} else {
			credentialState = result.JobCredentials.Dependency
			if *result.JobCredentials.Configured && (!*result.JobCredentials.MetadataAvailable || result.JobCredentials.Dependency == "unavailable") {
				logger.Warn("job credential metadata dependency unavailable")
			}
		}
		if !repositoryAgentsMetrics.record(result.RepositoryAgents, time.Now()) {
			logger.Warn("repository agent catalog observation unavailable")
		}
		if !executorExitMetrics.record(result.ExecutionExits, time.Now()) {
			logger.Warn("executor exit observation unavailable")
		}
		if !sessionReuseMetrics.record(result.SessionReuse, time.Now()) {
			logger.Warn("session reuse observation unavailable")
		}
		if !queueBacklogMetrics.record(result.QueueBacklog, time.Now()) {
			logger.Warn("queue backlog observation unavailable")
		}
		recordMaintenanceTick(true)
		for _, failure := range result.OutboxDrainFailed {
			logger.Warn("maintenance tick outbox entry failed; the Console retries and retires it", slog.String("entryId", failure.EntryID), slog.String("error", failure.Error))
		}
		logger.Info("maintenance tick completed", slog.Int("rerouted", len(result.Rerouted)), slog.Int("outboxDrainFailed", len(result.OutboxDrainFailed)), slog.String("jobCredentialState", credentialState))
	}
	tick()
	ticker := time.NewTicker(scheduleTickInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			tick()
		}
	}
}
