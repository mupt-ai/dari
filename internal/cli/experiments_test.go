package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
)

func experimentServer(t *testing.T, requests *[]string) *api.Client {
	t.Helper()
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*requests = append(*requests, r.Method+" "+r.URL.Path)
		switch {
		case r.URL.Path == "/v1/organizations/current/experimental-routers":
			_ = json.NewEncoder(w).Encode(map[string]any{"experimental_routers": []map[string]any{
				{"flag": "deepseek-subagent", "name": "DeepSeek Subagent"},
			}})
		case strings.HasSuffix(r.URL.Path, "/apply"):
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_experiment", "coding_agents": []string{}})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{})
		}
	}))
	t.Cleanup(server.Close)
	return api.New(server.URL).WithBearer("dari_test")
}

func TestTemplateIsTakenOutOfTheAgentsArguments(t *testing.T) {
	cases := []struct {
		name     string
		args     []string
		template string
		wantArgs []string
		wantErr  bool
		lookups  int
	}{
		{"separate value", []string{"--resume", "--router", "deepseek-subagent", "-p", "hi"}, "deepseek-subagent", []string{"--resume", "-p", "hi"}, false, 1},
		{"equals value", []string{"--router=deepseek-subagent"}, "deepseek-subagent", []string{}, false, 1},
		{"unknown template", []string{"--router", "nope"}, "", nil, true, 1},
		{"missing name", []string{"--router"}, "", nil, true, 0},
		// --default leaves with --router.
		{"default", []string{"--router", "deepseek-subagent", "--default", "-p", "hi"}, "deepseek-subagent", []string{"-p", "hi"}, false, 1},
		{"default without template", []string{"--default"}, "", nil, true, 0},
		{"after --", []string{"--", "--router", "deepseek-subagent"}, "", []string{"--", "--router", "deepseek-subagent"}, false, 0},
		// Agent flags never trigger a lookup.
		{"agent flags only", []string{"--resume", "--deepseek-subagent"}, "", []string{"--resume", "--deepseek-subagent"}, false, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var requests []string
			client := experimentServer(t, &requests)
			launch := agentLaunch{name: "claude", args: slices.Clone(tc.args)}
			experiment, err := takeAgentExperiment(context.Background(), client, &launch, io.Discard)
			if (err != nil) != tc.wantErr || len(requests) != tc.lookups {
				t.Fatalf("err = %v, requests = %v", err, requests)
			}
			if tc.wantErr {
				return
			}
			template := ""
			if experiment != nil {
				template = experiment.Flag
			}
			if template != tc.template || !slices.Equal(launch.args, tc.wantArgs) {
				t.Fatalf("template = %q, args = %v", template, launch.args)
			}
		})
	}
}

func TestRouterPublishCommandNeedsOnlyTheRouter(t *testing.T) {
	var requested string
	var body map[string]any
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested = r.Method + " " + r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&body)
		_ = json.NewEncoder(w).Encode(map[string]any{"flag": "deepseek-subagent"})
	}))
	defer server.Close()
	useTestAPIKey(t)

	cmd := newRootCmd("dev")
	var out bytes.Buffer
	cmd.SetOut(&out)
	cmd.SetArgs([]string{"--api-url", server.URL, "router", "publish", "rtr_source"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("dari router publish: %v", err)
	}
	if want := "POST /v1/organizations/current/experimental-routers"; requested != want {
		t.Fatalf("request = %q, want %q", requested, want)
	}
	// The server picks the flag and name from the router.
	if body["source_router_id"] != "rtr_source" || body["flag"] != nil {
		t.Fatalf("body = %v", body)
	}
	if !strings.Contains(out.String(), "dari <agent> --router deepseek-subagent") {
		t.Fatalf("output = %q", out.String())
	}
}

// A template may serve a model through another provider than the catalog
// names, here OpenCode Go, which only a subscription pays for. The copy then
// keeps no payment for the catalog's provider, which serves none of its
// models, and none for OpenCode Go, which takes no key or Dari Credits.
func TestExperimentPaysThroughTheTemplatesProvider(t *testing.T) {
	var put map[string]any
	copyRouter := map[string]any{
		"id": "rtr_copy", "client_key": "dari-experiment:flash", "coding_agents": []string{}, "enabled_models": []string{"deepseek/flash"},
		"model_providers": map[string]string{"deepseek/flash": "opencode-go"}, "model_sources": map[string][]string{"deepseek/flash": {"plan"}},
	}
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/organizations/current/routers":
			_ = json.NewEncoder(w).Encode(map[string]any{"routers": []map[string]any{copyRouter}})
		case strings.HasSuffix(r.URL.Path, "/apply"):
			_ = json.NewEncoder(w).Encode(copyRouter)
		case r.URL.Path == "/v1/organizations/current/routers/model-catalog":
			_ = json.NewEncoder(w).Encode(map[string]any{"groups": []map[string]any{{
				"provider": "fireworks", "provider_label": "Fireworks", "supports_managed_key": true,
				"models": []map[string]any{{"id": "deepseek/flash", "display_name": "Flash", "provider": "fireworks", "default_provider": "fireworks", "supports_managed_key": true}},
			}}})
		case r.URL.Path == "/v1/organizations/current/credentials":
			_ = json.NewEncoder(w).Encode(map[string]any{"credentials": []subscriptionCredential{planRow(opencodeGoSubscription.id)}})
		case r.Method == http.MethodPut:
			_ = json.NewDecoder(r.Body).Decode(&put)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_copy"})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{})
		}
	}))
	defer server.Close()
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	servePlansFrom(t, server.URL)
	client := api.New(server.URL).WithBearer("dari_test")
	experiment := agentExperiment{Flag: "flash", Name: "Flash", AllowBYOK: true, AllowManaged: true}
	if _, err := applyAgentExperiment(context.Background(), client, "claude", experiment, strings.NewReader(""), io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, sent := put["provider_key_sources"]; sent {
		t.Fatalf("provider_key_sources sent: %v", put)
	}
}

// A template model whose only way to pay is a setup step can still run it:
// Continue refuses until it does, and enter on the model asks for it.
func TestTemplatePickerRunsAModelsOnlySetupStep(t *testing.T) {
	model := agentModel{ID: "deepseek/flash", DisplayName: "Flash", Provider: "deepseek"}
	p := newAgentPickerState([]agentModel{model}, []string{model.ID}, nil, nil, map[string][]agentModelSource{
		model.ID: {{kind: "connect", provider: "opencode-go", label: "Connect OpenCode Go"}},
	})
	p.paying, p.fixed = true, true
	p.cursor = len(p.items()) - 1
	if done, _ := p.handleKey("enter"); done || p.warning == "" {
		t.Fatalf("continue: done = %v, warning = %q", done, p.warning)
	}
	p.cursor = 0
	if done, _ := p.handleKey("enter"); !done || p.action != 0 {
		t.Fatalf("enter: done = %v, action = %d", done, p.action)
	}
}
