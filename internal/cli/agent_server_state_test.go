package cli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestFreshMachineReusesConfiguredDefaultRouter(t *testing.T) {
	for _, agent := range []string{"claude", "pi", "codex", "opencode", "muse"} {
		t.Run(agent, func(t *testing.T) {
			useTestAPIKey(t)
			server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/organizations/current/routers":
					spec := map[string]any{"name": "Default", "main": []any{map[string]any{"models": []string{"openai/gpt-5.6-sol"}, "sources": []string{"plan", "managed"}}}}
					_ = json.NewEncoder(w).Encode(map[string]any{"routers": []map[string]any{{"id": "rtr_existing", "is_default": true, "enabled_models": []string{"openai/gpt-5.6-sol"}, "spec": spec}}})
				default:
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			t.Setenv("DARI_API_URL", server.URL)
			// No routing or onboarding cache is carried onto the second computer.
			t.Setenv("DARI_CONFIG_DIR", t.TempDir())
			var output strings.Builder
			id, err := ensureAgentRouter(t.Context(), agent, agentRoutingAccess{apiURL: server.URL, scope: "test-org", key: "dari_route"}, false, strings.NewReader(""), &output)
			if err != nil {
				t.Fatal(err)
			}
			if id != "rtr_existing" {
				t.Fatalf("router = %q", id)
			}
			if output.Len() != 0 {
				t.Fatalf("unexpected setup: %s", output.String())
			}
		})
	}
}
