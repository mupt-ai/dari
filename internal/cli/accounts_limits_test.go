package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/gateway"
)

func TestAccountsLimitsLocalOnly(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	t.Setenv("DARI_GATEWAY_URL", "https://remote.invalid")
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	calls := 0
	now := time.Now().UTC()
	at := func(d time.Duration) string { return now.Add(d).Format(time.RFC3339Nano) }
	observed, hold := at(0), at(2*time.Hour)
	plans := []subscriptionCredential{
		{Name: "CLAUDE", CredentialScope: "user", OAuthProvider: claudeSubscription.id, UnavailableUntil: &hold, SafeMetadata: map[string]string{"account_email": "private"}, Usage: &subscriptionUsage{ObservedAt: &observed, Windows: []subscriptionUsageWindow{
			{Label: "5 Hour", Minutes: 300, Utilization: .4, ResetsAt: hold},
			{Label: "Weekly", Minutes: 10080, Utilization: .5, ResetsAt: at(84 * time.Hour)},
			{Label: "Claude Fable Weekly", ModelFamily: "fable", ObservedAt: observed, Minutes: 10080, Utilization: .73, ResetsAt: at(84 * time.Hour)},
		}}, ModelHolds: []subscriptionModelHold{{Model: "fable", UnavailableUntil: hold, Reason: "private"}, {Model: "expired", UnavailableUntil: at(-time.Second)}}},
		{Name: "SECOND", CredentialScope: "user", OAuthProvider: claudeSubscription.id},
		{Name: "CODEX", CredentialScope: "user", OAuthProvider: codexSubscription.id, SafeMetadata: map[string]string{"sign_in": "codex"}, Usage: &subscriptionUsage{ObservedAt: &observed, Windows: []subscriptionUsageWindow{{Label: "Weekly", Minutes: 10080, Utilization: 1, ResetsAt: at(84 * time.Hour)}}}},
		{Name: "private", CredentialScope: "organization", OAuthProvider: claudeSubscription.id},
	}
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" || "http://"+r.URL.Host != gateway.LocalURL() {
			t.Fatalf("non-local request: %s", r.URL)
		}
		var body bytes.Buffer
		switch r.URL.Path {
		case "/v1/models":
		case "/v1/organizations/current/credentials":
			calls++
			if r.Header.Get("Authorization") != "Bearer fixture" || r.URL.Query().Get("refresh_usage") != "true" || r.URL.Query().Get("reported_only") != "true" {
				t.Fatal("expected authenticated local quota refresh")
			}
			_ = json.NewEncoder(&body).Encode(map[string]any{"credentials": plans})
		default:
			t.Fatal(r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(&body)}, nil
	})
	run := func(args ...string) string {
		cmd := newRootCmd("dev")
		cmd.SetArgs(append([]string{"accounts", "limits"}, args...))
		var out bytes.Buffer
		cmd.SetOut(&out)
		if err := cmd.Execute(); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.String(), "private") {
			t.Fatal(out.String())
		}
		return out.String()
	}
	if got := run("--json"); strings.TrimSpace(got) != `{"subscriptions":[]}` {
		t.Fatal(got)
	}
	if err := gateway.Save(gateway.Settings{LocalKey: "fixture"}); err != nil {
		t.Fatal(err)
	}
	text := run()
	for _, want := range []string{"Claude Fable Weekly", "27% left", "23 pp over", "20 pp under", "on pace", "resets in 3d 12h", "Plan held", "fable held", "SECOND", "Usage unavailable", "CODEX"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in %s", want, text)
		}
	}
	var data struct {
		Subscriptions []planLimits `json:"subscriptions"`
	}
	if err := json.Unmarshal([]byte(run("--json")), &data); err != nil {
		t.Fatal(err)
	}
	rows := data.Subscriptions
	if calls != 2 || len(rows) != 3 || len(rows[0].Windows) != 3 || len(rows[0].Holds) != 2 || rows[0].Windows[2].ModelFamily != "fable" || len(rows[2].Windows) != 1 || rows[2].Windows[0].PercentLeft != 0 || rows[2].Windows[0].Pace == nil || *rows[2].Windows[0].Pace != 50 {
		t.Fatalf("%+v", rows)
	}
}

func TestLimitsSkipUnreliablePace(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		age       time.Duration
		minutes   int
		freshness string
	}{
		{usageStaleAfter, 300, "stale"}, {-time.Minute, 300, "unknown"}, {0, 43200, "fresh"}, {0, 300, "fresh"},
	} {
		usage := accountsTestUsage(.5, now.Add(-tc.age))
		usage.Windows[0].Minutes = tc.minutes
		usage.Windows = append(usage.Windows, subscriptionUsageWindow{ResetsAt: "bad"}, subscriptionUsageWindow{ResetsAt: now.Format(time.RFC3339Nano)})
		row := limitsFor(subscriptionCredential{OAuthProvider: claudeSubscription.id, Usage: usage}, now)
		if len(row.Windows) != 1 || row.Windows[0].Freshness != tc.freshness || row.Windows[0].Pace != nil {
			t.Fatalf("%+v", row)
		}
	}
}

func TestLimitsRetainedWindowAge(t *testing.T) {
	now := time.Now()
	usage := accountsTestUsage(.1, now)
	usage.Windows[0].Minutes = 10080
	family := usage.Windows[0]
	family.ModelFamily = "fable"
	family.ObservedAt = now.Add(-time.Hour).Format(time.RFC3339Nano)
	usage.Windows = append(usage.Windows, family)
	row := limitsFor(subscriptionCredential{OAuthProvider: claudeSubscription.id, Usage: usage}, now)
	if row.Windows[0].Pace == nil || row.Windows[1].Pace != nil || row.Windows[1].Freshness != "stale" {
		t.Fatalf("%+v", row)
	}
}

func TestDesktopLimitsByLocalPlan(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
	rows := desktopLimits(json.RawMessage(`[
 {"id":"one","provider":"anthropic_claude_code","usage":[{"label":"Claude Fable Weekly","minutes":10080,"model_family":"fable","observed_at":"2026-12-01T00:00:00Z","utilization":0.73,"resets_at":"2026-12-04T12:00:00Z"}],"model_holds":[{"model":"fable","unavailable_until":"2026-12-01T01:00:00Z"}]},
 {"id":"two","provider":"anthropic_claude_code"},{"id":"local/x","provider":"local"}]`), now)
	if len(rows) != 2 || len(rows["one"]) != 2 || len(rows["two"]) != 1 {
		t.Fatal(rows)
	}
	window := rows["one"][0]
	if window.Label != "Claude Fable Weekly" || window.PercentLeft == nil || *window.PercentLeft != 27 ||
		window.EvenLeft == nil || *window.EvenLeft != 50 || window.Reset != "3d 12h" ||
		window.Detail != "23 pp over even usage" || rows["one"][1].Detail != "fable held for 1h 0m" ||
		rows["two"][0].Detail != "Usage unavailable" {
		t.Fatal(rows)
	}
}

func TestLegacyDesktopLabelsAndReconnect(t *testing.T) {
	now, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
	rows := desktopLimits(json.RawMessage(`[{"id":"one","provider":"anthropic_claude_code","needs_reconnect":true,"unavailable_until":"2026-12-02T00:00:00Z","usage":[{"model_family":"fable","minutes":10080,"utilization":0.25,"resets_at":"2026-12-02T00:00:00Z"}]}]`), now)
	if len(rows["one"]) != 1 || rows["one"][0].Label != "Claude Fable Weekly" || *rows["one"][0].PercentLeft != 75 || rows["one"][0].EvenLeft != nil {
		t.Fatal(rows)
	}
	until := now.Add(time.Hour).Format(time.RFC3339)
	row := limitsFor(subscriptionCredential{NeedsReconnect: true, UnavailableUntil: &until}, now)
	if row.Status != "needs_reconnect" || len(row.Holds) != 0 {
		t.Fatal(row)
	}
}

func TestLegacyWindowLabels(t *testing.T) {
	for minutes, want := range map[int]string{45: "45 Minute", 120: "2 Hour", 300: "5 Hour", 1440: "1 Day", 2880: "2 Day", 10080: "Weekly", 43200: "Monthly"} {
		if got := legacyWindowLabel(subscriptionUsageWindow{Minutes: minutes}); got != want {
			t.Errorf("%d minutes: got %q, want %q", minutes, got, want)
		}
	}
}

func TestChatGPTSignInOmitsMissingUsageButKeepsHolds(t *testing.T) {
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	rows := desktopLimits(json.RawMessage(`[
 {"id":"chat","provider":"openai_codex","sign_in":"chatgpt"},
 {"id":"held","provider":"openai_codex","sign_in":"chatgpt","unavailable_until":"2026-12-01T01:00:00Z"},
 {"id":"codex","provider":"openai_codex","sign_in":"codex"}]`), now)
	if len(rows) != 3 || len(rows["chat"]) != 0 || len(rows["held"]) != 1 || rows["held"][0].Detail != "Plan held for 1h 0m" ||
		len(rows["codex"]) != 1 || rows["codex"][0].Detail != "Usage unavailable" {
		t.Fatal(rows)
	}
}
