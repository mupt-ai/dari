package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestRouterAssignAgentCommand(t *testing.T) {
	var requested string
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested = r.Method + " " + r.URL.Path
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_123", "coding_agents": []string{"codex"}})
	}))
	defer server.Close()
	useTestAPIKey(t)

	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", server.URL, "router", "assign-agent", "rtr_123", "codex"})
	if err := captureStdout(t, func() error { return cmd.Execute() }); err != nil {
		t.Fatalf("dari router assign-agent: %v", err)
	}
	if want := "PUT /v1/organizations/current/routers/rtr_123/coding-agents/codex"; requested != want {
		t.Fatalf("request = %q, want %q", requested, want)
	}

	cmd = newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", server.URL, "router", "assign-agent", "rtr_123", "cursor"})
	cmd.SetErr(io.Discard)
	err := captureStdout(t, func() error { return cmd.Execute() })
	if err == nil || !strings.Contains(err.Error(), "agy, claude, codex, grok, hermes, muse, openclaw, opencode, pi") {
		t.Fatalf("unknown agent error = %v", err)
	}
}
