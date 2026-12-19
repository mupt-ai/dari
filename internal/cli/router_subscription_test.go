package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func routerSubscriptionTestServer(t *testing.T, body *map[string]any) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/organizations/current/routers/rtr_123":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":             "rtr_123",
				"name":           "Production",
				"enabled_models": []string{"openai/gpt-5.6-sol", "anthropic/claude-fable-5"},
			})
		case "GET /v1/organizations/current/routers/model-catalog":
			_, _ = w.Write([]byte(`{"groups":[{"provider":"openai","models":[{"id":"openai/gpt-5.6-sol"}]},{"provider":"anthropic","models":[{"id":"anthropic/claude-fable-5"}]}]}`))
		case "POST /v1/organizations/current/routers", "PUT /v1/organizations/current/routers/rtr_123":
			raw, _ := io.ReadAll(r.Body)
			*body = nil
			if err := json.Unmarshal(raw, body); err != nil {
				t.Fatalf("decode body: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_123"})
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestRouterSourcesRejectsBadValues(t *testing.T) {
	for _, tc := range []struct{ args []string }{
		{[]string{"--sources", "anthropic/claude-fable-5=reset,plan"}},
		{[]string{"--sources", "anthropic/claude-fable-5=plan,key,reset"}},
		{[]string{"--reset-min-hours", "-1"}},
		{[]string{"--sources", "anthropic/claude-fable-5=plan,api"}},
		{[]string{"--sources", "anthropic/claude-fable-5=plan,plan"}},
	} {
		var body map[string]any
		srv := routerSubscriptionTestServer(t, &body)
		useTestAPIKey(t)
		cmd := newRootCmd("dev")
		cmd.SilenceUsage, cmd.SilenceErrors = true, true
		cmd.SetArgs(append([]string{"--api-url", srv.URL, "router", "update", "rtr_123"}, tc.args...))
		if err := cmd.Execute(); err == nil {
			t.Fatalf("%v: no error", tc.args)
		}
		if body != nil {
			t.Fatalf("%v: sent %#v", tc.args, body)
		}
	}
}
