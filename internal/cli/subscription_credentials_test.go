package cli

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
)

func multipleSubscriptionsServer(t *testing.T, seen map[string]map[string]any) *httptest.Server {
	t.Helper()
	return httptest.NewServer(multipleSubscriptionsHandler(t, seen))
}

func multipleSubscriptionsHandler(t *testing.T, seen map[string]map[string]any) http.HandlerFunc {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seen[r.Method+" "+r.URL.Path] = body
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/organizations/current/credentials":
			_ = json.NewEncoder(w).Encode(map[string]any{"credentials": []any{
				map[string]any{
					"name": "OPENAI_CODEX_OAUTH_TOKEN_2", "credential_scope": "user", "oauth_provider": "openai_codex",
					"label": "Work Plus", "safe_metadata": map[string]any{"account_email": "second@example.test"},
					"created_at": "2026-10-02T00:00:00Z", "subscription_active": true,
				},
				map[string]any{
					"name": "OPENAI_CODEX_OAUTH_TOKEN", "credential_scope": "user", "oauth_provider": "openai_codex",
					"safe_metadata": map[string]any{"account_email": "first@example.test"}, "created_at": "2026-10-01T00:00:00Z",
					"unavailable_until": "2099-10-16T12:00:00Z", "unavailable_reason": "ChatGPT usage limit reached.",
				},
				map[string]any{
					"name": "OPENAI_CODEX_OAUTH_TOKEN_3", "credential_scope": "user", "oauth_provider": "openai_codex",
					"created_at": "2026-10-03T00:00:00Z",
				},
				map[string]any{
					"name": "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN", "credential_scope": "user",
					"oauth_provider": "anthropic_claude_code", "created_at": "2026-10-01T00:00:00Z", "subscription_active": true,
					"usage": map[string]any{
						"utilization": 0.2, "resets_at": "2099-10-16T12:00:00Z",
						"windows": []any{
							map[string]any{"minutes": 10080, "utilization": 0.2, "resets_at": "2099-10-16T12:00:00Z"},
							map[string]any{"model_family": "fable", "minutes": 10080, "utilization": 0.73, "resets_at": "2099-10-17T12:00:00Z"},
						},
					},
					"model_holds": []any{
						map[string]any{"model": "anthropic/claude-fable-5", "unavailable_until": "2099-10-16T12:00:00Z", "reason": "Claude Code seven day opus usage limit reached."},
						map[string]any{"model": "anthropic/claude-opus-5", "unavailable_until": "2020-10-16T12:00:00Z", "reason": "Claude Code seven day opus usage limit reached."},
					},
				},
				map[string]any{
					"name": "META_MUSE_OAUTH_TOKEN", "credential_scope": "user", "oauth_provider": "meta_muse",
					"created_at": "2026-10-04T00:00:00Z", "subscription_active": true,
				},
				map[string]any{"name": "OPENAI_API_KEY", "credential_scope": "organization"},
			}})
		case "POST /v1/organizations/current/credentials/OPENAI_CODEX_OAUTH_TOKEN/mark-available",
			"DELETE /v1/organizations/current/credentials/ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN",
			"PUT /v1/organizations/current/credentials/ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN/label",
			"POST /v1/organizations/current/credentials/META_MUSE_OAUTH_TOKEN/mark-available",
			"DELETE /v1/organizations/current/credentials/META_MUSE_OAUTH_TOKEN",
			"PUT /v1/organizations/current/credentials/META_MUSE_OAUTH_TOKEN/label":
			_ = json.NewEncoder(w).Encode(map[string]any{"name": "ok"})
		case "GET /v1/organizations/current/credentials/ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN/resets":
			_ = json.NewEncoder(w).Encode(map[string]any{"resets": []any{}, "read_at": nil})
		case "POST /v1/organizations/current/credentials/oauth/sessions":
			_ = json.NewEncoder(w).Encode(agentSubscriptionOAuthStart{
				SessionToken: "session", AuthorizationURL: "https://auth.openai.com/codex/device", UserCode: "ABCD-EFGH",
			})
		case "POST /v1/organizations/current/credentials/oauth/sessions/complete":
			_ = json.NewEncoder(w).Encode(map[string]any{"name": "OPENAI_CODEX_OAUTH_TOKEN"})
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	})
}

func TestSubscriptionListShowsConnectionOrderWithActiveAndHeld(t *testing.T) {
	useTestAPIKey(t)
	srv := multipleSubscriptionsServer(t, map[string]map[string]any{})
	defer srv.Close()

	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", srv.URL, "accounts", "subscription", "list"})
	output, err := captureStdoutBytes(t, cmd.Execute)
	if err != nil {
		t.Fatal(err)
	}
	var listed struct {
		Subscriptions []struct {
			Name, Provider, Status string
			AccountEmail           *string                 `json:"account_email"`
			ModelHolds             []subscriptionModelHold `json:"model_holds"`
			Usage                  *subscriptionUsage      `json:"usage"`
		} `json:"subscriptions"`
	}
	if err := json.Unmarshal(output, &listed); err != nil {
		t.Fatalf("decode %s: %v", output, err)
	}
	var got []string
	for _, s := range listed.Subscriptions {
		got = append(got, s.Provider+" "+s.Name+" "+s.Status)
	}
	want := []string{
		"claude-code ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN active",
		"muse-code META_MUSE_OAUTH_TOKEN active",
		"codex OPENAI_CODEX_OAUTH_TOKEN held",
		"codex OPENAI_CODEX_OAUTH_TOKEN_2 active",
		"codex OPENAI_CODEX_OAUTH_TOKEN_3 standby",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("subscriptions =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if email := listed.Subscriptions[3].AccountEmail; email == nil || *email != "second@example.test" {
		t.Fatalf("account_email = %v", email)
	}
	usage := listed.Subscriptions[0].Usage
	if usage == nil || len(usage.Windows) != 2 || usage.Windows[1].ModelFamily != "fable" || usage.Windows[1].Utilization != 0.73 {
		t.Fatalf("Fable usage lost in subscription list: %+v", usage)
	}
	// A model at its own limit leaves the plan active; a reset hold is gone.
	if holds := listed.Subscriptions[0].ModelHolds; len(holds) != 1 || holds[0].Model != "anthropic/claude-fable-5" {
		t.Fatalf("model_holds = %+v", holds)
	}
	if holds := listed.Subscriptions[2].ModelHolds; holds == nil || len(holds) != 0 {
		t.Fatalf("held plan model_holds = %+v, want empty", holds)
	}
}

func TestSubscriptionCommandsNeedANameWhenSeveralAreConnected(t *testing.T) {
	useTestAPIKey(t)
	seen := map[string]map[string]any{}
	srv := multipleSubscriptionsServer(t, seen)
	defer srv.Close()

	ambiguous := newRootCmd("dev")
	ambiguous.SetArgs([]string{"--api-url", srv.URL, "accounts", "subscription", "mark-available", "codex"})
	err := captureStdout(t, ambiguous.Execute)
	if err == nil || !strings.Contains(err.Error(), "pass one of: "+
		"OPENAI_CODEX_OAUTH_TOKEN, OPENAI_CODEX_OAUTH_TOKEN_2, OPENAI_CODEX_OAUTH_TOKEN_3") {
		t.Fatalf("err = %v", err)
	}

	// Dari's cloud holds no plans now: one it stored can only be disconnected.
	for _, args := range [][]string{
		{"accounts", "subscription", "mark-available", "openai_codex_oauth_token"},
		{"accounts", "subscription", "rename", "muse-code", "Muse Max"},
	} {
		cmd := newRootCmd("dev")
		cmd.SetArgs(append([]string{"--api-url", srv.URL}, args...))
		if err := captureStdout(t, cmd.Execute); err == nil || !strings.Contains(err.Error(), "no longer holds subscription plans") {
			t.Fatalf("dari %v: %v", args, err)
		}
	}
	for _, args := range [][]string{
		// The only Claude Code subscription is found by its provider alias.
		{"accounts", "subscription", "disconnect", "claude-code"},
		{"accounts", "subscription", "disconnect", "muse-code"},
	} {
		cmd := newRootCmd("dev")
		cmd.SetArgs(append([]string{"--api-url", srv.URL}, args...))
		if err := captureStdout(t, cmd.Execute); err != nil {
			t.Fatalf("dari %v: %v", args, err)
		}
	}
	for _, want := range []string{
		"DELETE /v1/organizations/current/credentials/ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN",
		"DELETE /v1/organizations/current/credentials/META_MUSE_OAUTH_TOKEN",
	} {
		if _, ok := seen[want]; !ok {
			t.Fatalf("did not see request %s", want)
		}
	}
	for request := range seen {
		if strings.HasSuffix(request, "/mark-available") || strings.HasSuffix(request, "/label") {
			t.Fatalf("sent %s to Dari's cloud", request)
		}
	}
}

func TestSubscriptionConnectNeverConnectsOnDarisCloud(t *testing.T) {
	useTestAPIKey(t)
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"vercel-token-pass", "--on", "dari"}, "--on local"},
		{[]string{"vercel-token-pass", "--on", "cloud"}, "--on local"},
		{[]string{"muse-code", "--reconnect", "meta_muse_oauth_token"}, "no longer holds subscription plans"},
		// Without --on a plan connects on this computer's gateway.
		{[]string{"vercel-token-pass"}, "tests never start this computer's gateway"},
	} {
		seen := map[string]map[string]any{}
		srv := multipleSubscriptionsServer(t, seen)
		cmd := newRootCmd("dev")
		cmd.SetIn(strings.NewReader("\n"))
		cmd.SetErr(&strings.Builder{})
		cmd.SetArgs(append([]string{"--api-url", srv.URL, "accounts", "subscription", "connect"}, tc.args...))
		err := captureStdout(t, cmd.Execute)
		srv.Close()
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("connect %v: %v, want %q", tc.args, err, tc.want)
		}
		if _, ok := seen["POST /v1/organizations/current/credentials/oauth/sessions"]; ok {
			t.Fatalf("connect %v started a sign-in on Dari's cloud", tc.args)
		}
	}
}

// Dari for Mac signs plans in and removes them through this computer's
// gateway alone: no terminal, no Dari sign-in. A sign-in starts and prints
// what to show, and is asked again until it has finished.
func TestSubscriptionsConnectAndDisconnectWithoutATerminal(t *testing.T) {
	setGatewayEnv(t, "")
	var asks int
	var seen []string
	computer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" "+body["provider"]+body["authorization_response"])
		switch {
		case r.URL.Path == "/v1/organizations/current/credentials/oauth/sessions" && body["provider"] == "meta_muse":
			_, _ = w.Write([]byte(`{"session_token":"sess_1","authorization_url":"https://meta.example/device","user_code":"BLXG-CHNZ"}`))
		case r.URL.Path == "/v1/organizations/current/credentials/oauth/sessions":
			_, _ = w.Write([]byte(`{"session_token":"sess_2","authorization_url":"https://claude.example/authorize"}`))
		case strings.HasSuffix(r.URL.Path, "/complete") && body["session_token"] == "sess_1":
			if asks++; asks == 1 {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"detail":"Meta approval is still pending. Enter the code at Meta, finish approval, then try again."}`))
				return
			}
			_, _ = w.Write([]byte(`{"name":"META_MUSE_OAUTH_TOKEN"}`))
		case strings.HasSuffix(r.URL.Path, "/complete") && body["authorization_response"] == "":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"detail":"Anthropic authorization was not completed."}`))
		case r.Method == http.MethodGet:
			_, _ = w.Write([]byte(`{"credentials":[{"name":"META_MUSE_OAUTH_TOKEN","oauth_provider":"meta_muse","credential_scope":"user"}]}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer computer.Close()
	original := computerClient
	computerClient = func(_ context.Context, _ io.Reader, _ io.Writer, needHosted bool) (*api.Client, error) {
		if needHosted {
			t.Error("asked for a Dari sign-in")
		}
		return api.New(computer.URL), nil
	}
	t.Cleanup(func() { computerClient = original })
	run := func(args ...string) (map[string]string, error) {
		out, err := captureStdoutBytes(t, func() error {
			cmd := newRootCmd("test")
			cmd.SetErr(io.Discard)
			cmd.SetArgs(append([]string{"accounts", "subscription"}, args...))
			return cmd.Execute()
		})
		var printed map[string]string
		_ = json.Unmarshal(out, &printed)
		return printed, err
	}

	// A code to enter: asked until the provider approves.
	started, err := run("connect", "muse-code", "--start")
	if err != nil || started["session_token"] != "sess_1" || started["user_code"] != "BLXG-CHNZ" || started["input"] != "" || started["note"] == "" {
		t.Fatalf("start = %v, %v", started, err)
	}
	for _, want := range []string{"pending", "connected"} {
		if got, err := run("connect", "muse-code", "--session", "sess_1"); err != nil || got["status"] != want {
			t.Fatalf("finish = %v, %v, want %s", got, err, want)
		}
	}
	// A code to bring back: an ask without it fails as the gateway says, not as pending.
	started, err = run("connect", "claude-code", "--start")
	if err != nil || started["input"] != "code" || started["authorization_url"] != "https://claude.example/authorize" {
		t.Fatalf("start = %v, %v", started, err)
	}
	if _, err := run("connect", "claude-code", "--session", "sess_2"); err == nil {
		t.Fatal("an unfinished Claude sign-in read as pending")
	}
	if got, err := run("connect", "claude-code", "--session", "sess_2", "--code", "abc#def"); err != nil || got["status"] != "connected" {
		t.Fatalf("finish = %v, %v", got, err)
	}
	if _, err := run("disconnect", "meta_muse_oauth_token", "--on", "local"); err != nil {
		t.Fatalf("disconnect: %v", err)
	}
	if last := seen[len(seen)-1]; last != "DELETE /v1/organizations/current/credentials/META_MUSE_OAUTH_TOKEN?scope=user " {
		t.Fatalf("disconnect sent %q", last)
	}
	if !strings.HasSuffix(seen[len(seen)-3], "abc#def") {
		t.Fatalf("finish sent %q", seen[len(seen)-3])
	}
}
