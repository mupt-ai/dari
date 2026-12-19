package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

// The models picker replaces only `main`, keeps the rest of the spec as
// written, and writes block-style YAML.
func TestWithMainKeepsTheRestOfTheSpec(t *testing.T) {
	spec := "name: Work\nretries: 2\nmain:\n  - models:\n      - openai/gpt-6.2-sol\nsubagents:\n  - models:\n      - anthropic/claude-sonnet-5-5\n"
	got, err := withMain(spec, []routerSpecStep{
		{Models: []routerSpecModel{{ID: "anthropic/claude-opus-5-5", Thinking: []string{"high"}}, {ID: "openai/gpt-6.2-sol"}}, Sources: []string{"plan", "key"}},
		{Models: []routerSpecModel{{ID: "local/qwen4-35b-a3b"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := `name: Work
retries: 2
main:
  - models:
      - id: anthropic/claude-opus-5-5
        thinking:
          - high
      - openai/gpt-6.2-sol
    sources:
      - plan
      - key
  - models:
      - local/qwen4-35b-a3b
subagents:
  - models:
      - anthropic/claude-sonnet-5-5
`
	if got != want {
		t.Fatalf("spec =\n%s\nwant\n%s", got, want)
	}
}

func TestRouterSpecDocReadsTiersAndSources(t *testing.T) {
	router := agentRouter{Spec: map[string]any{
		"name": "Plans",
		"main": []any{
			map[string]any{"models": []any{"anthropic/claude-opus-5-5", map[string]any{"id": "deepseek-ai/DeepSeek-V4.1-Flash-1017", "provider": "opencode-go"}}},
			map[string]any{"reset": []any{"claude"}},
		},
	}}
	doc, err := router.doc()
	if err != nil {
		t.Fatal(err)
	}
	var providers []string
	for _, model := range doc.models() {
		providers = append(providers, model.provider())
	}
	if !slices.Equal(providers, []string{"anthropic", "opencode-go"}) || !doc.paidOnlyByPlans() || doc.isOneTier() {
		t.Fatalf("providers = %v, plans only = %v, one tier = %v", providers, doc.paidOnlyByPlans(), doc.isOneTier())
	}
	// A model with its own key source, or a local model, is paid for without plans.
	for _, model := range []any{map[string]any{"id": "openai/gpt-6.2-sol", "sources": []any{"key"}}, "local/qwen4-35b-a3b"} {
		router.Spec["main"] = []any{map[string]any{"models": []any{"anthropic/claude-opus-5-5", model}}}
		if doc, _ := router.doc(); doc.paidOnlyByPlans() {
			t.Fatalf("%v: plans only", model)
		}
	}
}

// A launch on a router only plans pay for fails when no connected plan
// serves any of its models, and says what would.
func TestLaunchNeedsAPlanForAPlanOnlyRouter(t *testing.T) {
	useTestAPIKey(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/organizations/current/routers":
			spec := map[string]any{"name": "Claude", "main": []any{map[string]any{"models": []string{"anthropic/claude-opus-5-5"}}}}
			_ = json.NewEncoder(w).Encode(map[string]any{"routers": []map[string]any{
				{"id": "rtr_default", "name": "Default", "is_default": true, "enabled_models": []string{"openai/gpt-6.2-sol"}, "spec": map[string]any{"name": "Default", "main": []any{map[string]any{"models": []string{"openai/gpt-6.2-sol"}, "sources": []string{"managed"}}}}},
				{"id": "rtr_claude", "name": "Claude", "coding_agents": []string{"claude_code"}, "enabled_models": []string{"anthropic/claude-opus-5-5"}, "spec": spec},
			}})
		case "/v1/organizations/current/credentials":
			_ = json.NewEncoder(w).Encode(map[string]any{"credentials": []any{}})
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	servePlansFrom(t, server.URL)
	_, err := ensureAgentRouter(t.Context(), "claude", agentRoutingAccess{apiURL: server.URL}, false, strings.NewReader(""), &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "no connected plan pays for any model on Claude") || !strings.Contains(err.Error(), "dari accounts subscription connect claude-code") {
		t.Fatalf("err = %v", err)
	}
}

func TestAccountsOrderSendsThePlanOrder(t *testing.T) {
	useTestAPIKey(t)
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/v1/organizations/current/credentials/plan-order" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		_ = json.NewEncoder(w).Encode(map[string]any{"credentials": []any{}})
	}))
	defer server.Close()
	servePlansFrom(t, server.URL)
	for kind, provider := range map[string]string{"claude": "anthropic_claude_code", "chatgpt": "openai_codex", "codex": "openai_codex", "xai_grok": "xai_grok"} {
		cmd := newRootCmd("dev")
		cmd.SetArgs([]string{"accounts", "order", kind, "second", "first"})
		if err := captureStdout(t, cmd.Execute); err != nil {
			t.Fatal(err)
		}
		if body["provider"] != provider || !slices.Equal(body["names"].([]any), []any{"SECOND", "FIRST"}) {
			t.Fatalf("%s: body = %v", kind, body)
		}
	}
	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"accounts", "order", "gemini", "ONE"})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "unknown kind of plan") {
		t.Fatalf("err = %v", err)
	}
}
