package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/api"
)

// A ChatGPT plan can sign in with the Codex CLI's device code instead: Dari
// shows the code, the CLI asks for the Codex method, and completion carries no
// authorization response.
func TestChatGPTCodexSignInUsesTheDeviceCodeAndEmptyCompletion(t *testing.T) {
	useTestAPIKey(t)
	var started, completed map[string]any
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/organizations/current/credentials/oauth/sessions":
			_ = json.NewDecoder(r.Body).Decode(&started)
			_ = json.NewEncoder(w).Encode(agentSubscriptionOAuthStart{SessionToken: "session", AuthorizationURL: "https://auth.openai.com/codex/device", UserCode: "ABCD-EFGH"})
		case "POST /v1/organizations/current/credentials/oauth/sessions/complete":
			_ = json.NewDecoder(r.Body).Decode(&completed)
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
	}))
	defer server.Close()
	var output strings.Builder
	original := openAgentBrowser
	openAgentBrowser = func(string) bool { return false }
	t.Cleanup(func() { openAgentBrowser = original })
	ctx := withChatGPTSignIn(context.Background(), "codex")
	if err := connectAgentPersonalSubscription(ctx, codexSubscription, api.New(server.URL), strings.NewReader("\n"), &output, ""); err != nil {
		t.Fatal(err)
	}
	if started["sign_in"] != "codex" {
		t.Errorf("start = %#v", started)
	}
	if completed["session_token"] != "session" || completed["authorization_response"] != "" {
		t.Fatalf("completion = %#v", completed)
	}
	for _, want := range []string{"ABCD-EFGH", "auth.openai.com/codex/device", "may put the account at risk"} {
		if !strings.Contains(output.String(), want) {
			t.Errorf("output missing %q: %s", want, output.String())
		}
	}
}

func TestChatGPTSignInIsChosenByFlagAndDefaultsToCodexOffATerminal(t *testing.T) {
	var none strings.Builder
	got, err := chooseChatGPTSignIn(context.Background(), strings.NewReader(""), &none)
	if err != nil || got.id != "codex" {
		t.Fatalf("default = %#v, %v", got, err)
	}
	got, err = chooseChatGPTSignIn(withChatGPTSignIn(context.Background(), "chatgpt"), strings.NewReader(""), &none)
	if err != nil || got.id != "chatgpt" {
		t.Fatalf("flag = %#v, %v", got, err)
	}
	if _, err = chooseChatGPTSignIn(withChatGPTSignIn(context.Background(), "device"), strings.NewReader(""), &none); err == nil {
		t.Fatal("an unknown sign-in was accepted")
	}
}

func TestOnlyACodexSignInChatGPTPlanBanksResets(t *testing.T) {
	plan := func(signIn string) subscriptionCredential {
		return subscriptionCredential{OAuthProvider: codexSubscription.id, SafeMetadata: map[string]string{"sign_in": signIn}}
	}
	if hasBankedResets(plan("chatgpt")) || !hasBankedResets(plan("codex")) {
		t.Error("ChatGPT plans bank resets only on the Codex sign-in")
	}
	if !hasBankedResets(subscriptionCredential{OAuthProvider: claudeSubscription.id}) {
		t.Error("a Claude Code plan banks resets")
	}
}

// A ChatGPT sign-in returns to a 127.0.0.1 address: the CLI listens there,
// or takes the address pasted when another sign-in holds its port, and hands
// Dari the whole address the browser landed on.
func TestChatGPTSubscriptionHandsDariTheAddressItsSignInLandsOn(t *testing.T) {
	for _, portBusy := range []bool{false, true} {
		t.Run(map[bool]string{false: "listens", true: "pasted"}[portBusy], func(t *testing.T) {
			useTestAPIKey(t)
			held, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			redirect := fmt.Sprintf("http://%s/auth/callback", held.Addr())
			if portBusy {
				defer held.Close()
			} else {
				held.Close()
			}
			landed := redirect + "?code=c&state=s&client_id=oaiapp_1"
			var completed map[string]any
			server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case "POST /v1/organizations/current/credentials/oauth/sessions":
					authorize := "https://auth.openai.com/api/accounts/authorize?" + url.Values{"redirect_uri": {redirect}, "state": {"s"}}.Encode()
					_ = json.NewEncoder(w).Encode(agentSubscriptionOAuthStart{SessionToken: "session", AuthorizationURL: authorize})
				case "POST /v1/organizations/current/credentials/oauth/sessions/complete":
					_ = json.NewDecoder(r.Body).Decode(&completed)
					w.WriteHeader(http.StatusOK)
				default:
					t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
			}))
			defer server.Close()
			original := openAgentBrowser
			openAgentBrowser = func(string) bool {
				if !portBusy {
					// The user continues and the browser lands on the CLI.
					go func() {
						if response, err := http.Get(landed); err == nil {
							response.Body.Close()
						}
					}()
				}
				return true
			}
			t.Cleanup(func() { openAgentBrowser = original })
			stdin := ""
			if portBusy {
				stdin = landed + "\n"
			}
			var output strings.Builder
			if err := connectAgentPersonalSubscription(withChatGPTSignIn(context.Background(), "chatgpt"), codexSubscription, api.New(server.URL), strings.NewReader(stdin), &output, ""); err != nil {
				t.Fatal(err)
			}
			if completed["session_token"] != "session" || completed["authorization_response"] != landed {
				t.Fatalf("completion = %#v", completed)
			}
			if !strings.Contains(output.String(), "Continue with ChatGPT in your browser") {
				t.Errorf("output = %s", output.String())
			}
		})
	}
}

func TestMuseCodeSubscriptionRetriesWhileMetaApprovalIsPending(t *testing.T) {
	useTestAPIKey(t)
	completions := 0
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/organizations/current/credentials/oauth/sessions":
			_ = json.NewEncoder(w).Encode(agentSubscriptionOAuthStart{SessionToken: "session", AuthorizationURL: "https://auth.meta.com/oauth/device/?code=BLXG-CHNZ", UserCode: "BLXG-CHNZ"})
		case "POST /v1/organizations/current/credentials/oauth/sessions/complete":
			completions++
			if completions == 1 {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"detail": "Meta approval is still pending. Enter the code at Meta, finish approval, then try again."})
				return
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
	}))
	defer server.Close()
	var output strings.Builder
	original := openAgentBrowser
	openAgentBrowser = func(string) bool { return false }
	t.Cleanup(func() { openAgentBrowser = original })
	err := connectAgentPersonalSubscription(context.Background(), museSubscription, api.New(server.URL), strings.NewReader("\n\n"), &output, "")
	if err != nil {
		t.Fatal(err)
	}
	if completions != 2 {
		t.Fatalf("completions = %d, want 2", completions)
	}
	for _, want := range []string{"Enter this code at Meta: BLXG-CHNZ", "Meta approval is still pending.", "Muse Code subscription connected"} {
		if !strings.Contains(output.String(), want) {
			t.Errorf("output missing %q: %s", want, output.String())
		}
	}
}

func TestAgentChoiceLinesNumberGroupedAccounts(t *testing.T) {
	resets := time.Now().Add(2 * time.Hour)
	claude := subscriptionCredential{Name: "CLAUDE", OAuthProvider: claudeSubscription.id, Usage: &subscriptionUsage{Windows: []subscriptionUsageWindow{{Label: "5 Hour", Utilization: 0.4, ResetsAt: resets.Format(time.RFC3339)}}}}
	lines := agentChoiceLines("", nil, nil, []agentChoiceOption{
		{heading: "Subscriptions", label: subscriptionLabel(claude, true, subscriptionColumnsFor([]subscriptionCredential{claude})), details: subscriptionDetailLines(claude, subscriptionColumnsFor([]subscriptionCredential{claude}))},
		{heading: "API Keys", label: "Vercel AI Gateway"},
		{heading: "Settings", label: "Done"},
		{label: "Add a subscription"},
	}, 2, "esc close", 0)
	got := stripANSI(strings.Join(lines, "\n"))
	meter := "      5 Hour  ▰▰▰▰▱▱▱▱▱▱  40% used       resets " + usageResetTime(resets)
	// Every rule ends where the widest line does.
	rule := func(heading string) string {
		return "◆ " + heading + " " + strings.Repeat("─", len([]rune(meter))-len([]rune(heading))-3)
	}
	want := rule("Subscriptions") + "\n\n" +
		"  [1] Claude Code         CLAUDE\n" +
		meter + "\n" +
		"\n" + rule("API Keys") + "\n\n" +
		"  [2] Vercel AI Gateway\n" +
		"\n" + rule("Settings") + "\n\n" +
		"❯ [3] Done\n" +
		"  [4] Add a subscription\n\n" +
		"  ↑↓ move · enter confirm · esc close"
	if got != want {
		t.Fatalf("lines:\n%s\nwant:\n%s", got, want)
	}
}

func TestSubscriptionLinesMarkEveryLimitReached(t *testing.T) {
	resets := time.Now().Add(72 * time.Hour)
	lines := subscriptionLines(subscriptionCredential{
		OAuthProvider: claudeSubscription.id,
		SafeMetadata:  map[string]string{"account_email": "you@example.com", "plan": "Max"},
		ModelHolds:    []subscriptionModelHold{{Model: "anthropic/claude-fable-5", DisplayName: "Claude Fable 5", UnavailableUntil: resets.Format(time.RFC3339)}},
	}, false)
	if len(lines) != 2 || stripANSI(lines[0]) != "  • you@example.com (Max)" {
		t.Fatalf("lines = %q", lines)
	}
	if !strings.Contains(lines[1], ansiRed+"Limit reached") {
		t.Fatalf("limit not highlighted: %q", lines[1])
	}
}

func TestSubscriptionDetailsShowPlanAndRenewal(t *testing.T) {
	renews := time.Now().Add(72 * time.Hour)
	got := subscriptionDetails(subscriptionCredential{SubscriptionActive: true, SafeMetadata: map[string]string{"plan": "Pro", "renews_at": renews.Format(time.RFC3339)}})
	want := []string{"Renews " + renews.Local().Format("Jan 2")}
	if !slices.Equal(got, want) {
		t.Fatalf("details = %q, want %q", got, want)
	}
	// A renewal date already past is a stale snapshot, not news.
	lapsed := subscriptionDetails(subscriptionCredential{SafeMetadata: map[string]string{"renews_at": "2026-01-05T00:00:00Z"}})
	if len(lapsed) != 0 {
		t.Fatalf("lapsed details = %q", lapsed)
	}
}

func TestSubscriptionDetailsShowEachModelAtItsLimit(t *testing.T) {
	resets := time.Now().Add(72 * time.Hour)
	got := subscriptionDetails(subscriptionCredential{ModelHolds: []subscriptionModelHold{
		{Model: "anthropic/claude-fable-5", DisplayName: "Claude Fable 5", UnavailableUntil: resets.Format(time.RFC3339), Reason: "Claude Code seven day fable usage limit reached."},
		// A server that sends no display name shows the id.
		{Model: "anthropic/claude-opus-5-5", UnavailableUntil: resets.Format(time.RFC3339)},
		{Model: "anthropic/claude-opus-5", UnavailableUntil: time.Now().Add(-time.Minute).Format(time.RFC3339)},
	}})
	want := []string{
		"Claude Fable 5 · Limit reached · Resets " + usageResetTime(resets),
		"anthropic/claude-opus-5-5 · Limit reached · Resets " + usageResetTime(resets),
	}
	if !slices.Equal(got, want) {
		t.Fatalf("details = %q, want %q", got, want)
	}
}

func TestSubscriptionDetailsShowEachWindowAsTheAPINamesIt(t *testing.T) {
	fiveHours := time.Now().Add(2 * time.Hour)
	week := time.Now().Add(96 * time.Hour)
	fableWeek := time.Now().Add(72 * time.Hour)
	usage := &subscriptionUsage{Windows: []subscriptionUsageWindow{
		{Label: "5 Hour", Minutes: 300, Utilization: 1, ResetsAt: fiveHours.Format(time.RFC3339)},
		{Label: "Weekly", Minutes: 10080, Utilization: 0.01, ResetsAt: week.Format(time.RFC3339)},
		{Label: "Claude Fable Weekly", ModelFamily: "fable", Minutes: 10080, Utilization: 0.02, ResetsAt: fableWeek.Format(time.RFC3339)},
		// A window that reset since the listing is gone.
		{Label: "Monthly", Minutes: 43200, Utilization: 0.5, ResetsAt: time.Now().Add(-time.Minute).Format(time.RFC3339)},
	}}
	got := subscriptionDetails(subscriptionCredential{Usage: usage})
	want := []string{
		"5 Hour · Limit reached · Resets " + usageResetTime(fiveHours),
		"Weekly · 1% used · Resets " + usageResetTime(week),
		"Claude Fable Weekly · 2% used · Resets " + usageResetTime(fableWeek),
	}
	if !slices.Equal(got, want) {
		t.Fatalf("details = %q, want %q", got, want)
	}
	// A full Fable window already names the Fable hold.
	usage.Windows[2].Utilization = 1
	got = subscriptionDetails(subscriptionCredential{Usage: usage, ModelHolds: []subscriptionModelHold{
		{Model: "anthropic/claude-fable-5", DisplayName: "Claude Fable 5", UnavailableUntil: fableWeek.Format(time.RFC3339)},
	}})
	if want := "Claude Fable Weekly · Limit reached · Resets " + usageResetTime(fableWeek); len(got) != 3 || got[2] != want {
		t.Fatalf("full Fable details = %q, want last %q", got, want)
	}
}

func TestSubscriptionDetailsSayWhenAStaleReadingWasRead(t *testing.T) {
	week := time.Now().Add(96 * time.Hour)
	windows := []subscriptionUsageWindow{{Label: "Weekly", Minutes: 10080, Utilization: 0.92, ResetsAt: week.Format(time.RFC3339)}}
	observed := time.Now().Add(-2 * time.Hour)
	stale := observed.Format(time.RFC3339Nano)
	got := subscriptionDetails(subscriptionCredential{Usage: &subscriptionUsage{Windows: windows, ObservedAt: &stale}})
	if want := []string{"Weekly · 92% used · Resets " + usageResetTime(week), "Usage as of " + usageResetTime(observed)}; !slices.Equal(got, want) {
		t.Fatalf("stale details = %q, want %q", got, want)
	}
	fresh := time.Now().Add(-time.Minute).Format(time.RFC3339Nano)
	if got := subscriptionDetails(subscriptionCredential{Usage: &subscriptionUsage{Windows: windows, ObservedAt: &fresh}}); len(got) != 1 {
		t.Fatalf("fresh details = %q, want only the window", got)
	}
}

// With no one to press Enter, as when an agent runs the command, connecting
// waits for the approval by itself.
func TestDeviceCodeSubscriptionWaitsForApprovalWithoutATerminal(t *testing.T) {
	useTestAPIKey(t)
	completions := 0
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/organizations/current/credentials/oauth/sessions":
			_ = json.NewEncoder(w).Encode(agentSubscriptionOAuthStart{SessionToken: "session", AuthorizationURL: "https://auth.meta.com/oauth/device/?code=BLXG-CHNZ", UserCode: "BLXG-CHNZ"})
		case "POST /v1/organizations/current/credentials/oauth/sessions/complete":
			completions++
			if completions < 3 {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"detail": "Meta approval is still pending. Enter the code at Meta, finish approval, then try again."})
				return
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
	}))
	defer server.Close()
	var output strings.Builder
	original, poll := openAgentBrowser, agentApprovalPoll
	openAgentBrowser, agentApprovalPoll = func(string) bool { return false }, time.Millisecond
	t.Cleanup(func() { openAgentBrowser, agentApprovalPoll = original, poll })
	// Empty stdin: the wait for Enter ends at once.
	if err := connectAgentPersonalSubscription(context.Background(), museSubscription, api.New(server.URL), strings.NewReader(""), &output, ""); err != nil {
		t.Fatal(err)
	}
	if completions != 3 || !strings.Contains(output.String(), "Waiting for the approval at Meta") {
		t.Fatalf("completions = %d, output: %s", completions, output.String())
	}
}

func TestAgentChoiceLinesShowASpinnerForTheBusyOption(t *testing.T) {
	lines := agentChoiceLines("", nil, nil, []agentChoiceOption{{label: "One"}, {label: "Two", busy: "⠋"}}, 1, "esc back", 0)
	got := stripANSI(strings.Join(lines, "\n"))
	if !strings.Contains(got, "  [1] One\n❯  ⠋  Two") {
		t.Fatalf("lines:\n%s", got)
	}
}

func TestVercelTokenPassAsksForItsKey(t *testing.T) {
	lines := strings.Join(agentOAuthLines(vercelTokenPassSubscription, "https://vercel.com/docs/ai-gateway", false, "", 80), "\n")
	if !strings.Contains(lines, "Paste your Vercel Token Pass key:") || strings.Contains(lines, "code#state") {
		t.Fatalf("Vercel Token Pass prompt = %q, want a key prompt", lines)
	}
}
