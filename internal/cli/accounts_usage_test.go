package cli

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/api"
)

func accountsTestUsage(used float64, at time.Time) *subscriptionUsage {
	observed := at.Format(time.RFC3339Nano)
	return &subscriptionUsage{ObservedAt: &observed, Windows: []subscriptionUsageWindow{{
		Label: "Weekly", Utilization: used, ResetsAt: at.Add(7 * 24 * time.Hour).Format(time.RFC3339Nano),
	}}}
}

func TestAccountsHidesCachedUsageUntilRefreshFinishes(t *testing.T) {
	now := time.Now()
	cached := subscriptionCredential{ID: "codex", Name: "CODEX", OAuthProvider: codexSubscription.id,
		CredentialScope: "user", SafeMetadata: map[string]string{"sign_in": "codex"}, Usage: accountsTestUsage(.4, now.Add(-2*time.Hour))}
	fresh := cached
	fresh.Usage = accountsTestUsage(.03, now)
	label := "Changed while refreshing"
	fresh.Label = &label
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		plan := cached
		if r.URL.Query().Get("refresh_usage") == "true" {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			plan = fresh
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"credentials": []subscriptionCredential{plan}})
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client := api.New(server.URL)
	plans, err := listSubscriptions(ctx, client, false)
	if err != nil || len(plans) != 1 || !needsUsageRefresh(plans[0]) {
		t.Fatalf("expected a cached plan due for refresh: %v, %v", plans, err)
	}
	fetch := fetchSubscriptionUsage(ctx, client)
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("did not request refreshed usage")
	}
	refresh := fetch.choiceRefresh(plans, fetch.showsLoading(plans[0]), func(_ []string, options []agentChoiceOption, plans []subscriptionCredential, frame string) ([]string, []agentChoiceOption) {
		return subscriptionSummaryRows(plans[0], plans, frame), options
	})
	if !refresh.animate {
		t.Fatal("the stale Codex plan should show a spinner")
	}
	for _, frame := range agentSpinnerFrames[:2] {
		rows, _ := refresh.render(nil, nil, frame)
		got := stripAgentANSI(strings.Join(rows, "\n"))
		if !strings.Contains(got, frame+" Refreshing usage…") || strings.Contains(got, "40% used") || strings.Contains(got, "Last read") {
			t.Fatalf("pending display: %s", got)
		}
	}
	close(release)
	select {
	case <-fetch.done:
	case <-ctx.Done():
		t.Fatal("refresh did not finish")
	}
	rows, _ := refresh.render(nil, nil, "")
	if got := strings.Join(rows, "\n"); !strings.Contains(got, "3% used") || strings.Contains(got, "Last read") || strings.Contains(got, "Refreshing usage") || strings.Contains(got, label) {
		t.Fatalf("refreshed display: %s", got)
	}
	if fetch.showsLoading(fresh) || needsUsageRefresh(fresh) {
		t.Fatal("fresh usage does not need a spinner or another refresh")
	}
}

func TestAccountsDoesNotReplaceCachedUsageWithoutANewerReportForTheSameAccount(t *testing.T) {
	now := time.Now()
	cached := subscriptionCredential{ID: "codex", Name: "CODEX", OAuthProvider: codexSubscription.id,
		SafeMetadata: map[string]string{"sign_in": "codex", "account_id": "original"}, Usage: accountsTestUsage(.4, now.Add(-2*time.Hour))}
	for _, fresh := range [][]subscriptionCredential{
		nil,               // failed refresh
		{{ID: cached.ID}}, // no reading
		{{ID: cached.ID, SafeMetadata: cached.SafeMetadata, Usage: accountsTestUsage(.8, now.Add(-3*time.Hour))}},
		{{ID: cached.ID, SafeMetadata: map[string]string{"sign_in": "codex", "account_id": "different"}, Usage: accountsTestUsage(.03, now)}},
	} {
		got := withRefreshedUsage([]subscriptionCredential{cached}, fresh)
		if got[0].Usage != cached.Usage {
			t.Fatalf("lost cached usage when refreshed plans were %+v", fresh)
		}
		if text := strings.Join(subscriptionSummaryRows(got[0], got, ""), "\n"); !strings.Contains(text, "40% used") || !strings.Contains(text, "Last read 2 hours ago") {
			t.Fatalf("fallback display: %s", text)
		}
	}
	cached.SafeMetadata = map[string]string{"sign_in": "chatgpt"}
	if needsUsageRefresh(cached) || (&subscriptionUsageFetch{startedAt: now}).showsLoading(cached) {
		t.Fatal("Sign in with ChatGPT has no usage report")
	}
}
