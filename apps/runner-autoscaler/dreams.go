package main

import (
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// An unavailable readiness source only narrows this claim. The probe never
// receives the executor's Work token or makes a model request.
func dreamsReady(endpoint string) bool {
	client := http.Client{Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Get(endpoint)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	var result struct {
		Status string
		Data   struct {
			Result []struct{ Value []json.RawMessage }
		}
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&result) != nil || result.Status != "success" || len(result.Data.Result) != 1 {
		return false
	}
	sample := result.Data.Result[0].Value
	return len(sample) == 2 && string(sample[1]) == `"1"`
}

type dreamSuccess struct {
	Repository  string  `json:"repository"`
	LastSuccess *string `json:"lastSuccess"`
}

var dreamLastSuccess = prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "lcars_dream_last_success_timestamp_seconds", Help: "Last successful reconciliation per enabled scheduled dream. Zero means no successful baseline."}, []string{"repository"})
var dreamObserved = prometheus.NewGauge(prometheus.GaugeOpts{Name: "lcars_dream_observed_timestamp_seconds", Help: "Time of the last complete scheduled dream observation. Zero means unavailable."})

func recordDreams(rows []dreamSuccess) {
	dreamLastSuccess.Reset()
	dreamObserved.Set(0)
	if rows == nil || len(rows) > 32 {
		return
	}
	values := make(map[string]float64, len(rows))
	for _, row := range rows {
		if _, seen := values[row.Repository]; seen || row.Repository == "" || len(row.Repository) > 160 {
			return
		}
		var timestamp float64
		if row.LastSuccess != nil {
			at, err := time.Parse(time.RFC3339Nano, *row.LastSuccess)
			if err != nil || at.Unix() <= 0 || at.After(time.Now().Add(30*time.Second)) {
				return
			}
			timestamp = float64(at.Unix())
		}
		values[row.Repository] = timestamp
	}
	for repo, timestamp := range values {
		dreamLastSuccess.WithLabelValues(repo).Set(timestamp)
	}
	dreamObserved.SetToCurrentTime()
}
