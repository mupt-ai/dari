package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestTracesSearchShowsMatchingSessions(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if r.URL.Path != "/v1/organizations/current/routing/activity/conversations" || query.Get("search") != "stripe webhook" || query.Get("limit") != "20" {
			t.Errorf("unexpected request %s", r.URL)
		}
		// Without --since, the last 30 days.
		from, err := time.Parse(time.RFC3339Nano, query.Get("from"))
		if err != nil || time.Since(from) < 29*24*time.Hour || time.Since(from) > 31*24*time.Hour {
			t.Errorf("from = %q", query.Get("from"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"conversation_count":3,"conversations":[
			{"conversation_ref":"rreq_1","title":"Fix webhook retries","last_at":"2026-12-03T20:00:00Z","model_steps":12,
			 "search_match":{"request_id":"rreq_5","excerpt":"…the stripe webhook drops invoice.created…"}},
			{"conversation_ref":"rreq_9","title":null,"last_at":"2026-12-01T20:00:00Z","model_steps":2,"search_match":null}]}`)
	}))
	defer srv.Close()
	useTestAPIKey(t)
	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", srv.URL, "traces", "search", "stripe", "webhook"})
	output, err := captureStdoutBytes(t, cmd.Execute)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"Fix webhook retries  (12 steps)\n  …the stripe webhook drops invoice.created…\n  dari traces get rreq_1\n",
		"Untitled  (2 steps)\n  dari traces get rreq_9\n",
		"Showing 2 of 3 sessions; use --limit for more.",
	} {
		if !strings.Contains(string(output), want) {
			t.Errorf("output lacks %q:\n%s", want, output)
		}
	}
}
