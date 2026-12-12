package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRouterModelReadsTheModelsEvalsWithTheOrgKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/organizations/current/routing/model-evals" {
			t.Fatalf("%s %s", r.Method, r.URL.Path)
		}
		if got := r.URL.Query().Get("model"); got != "moonshotai/Kimi-K3.1-Pro" {
			t.Fatalf("model = %q", got)
		}
		if auth := r.Header.Get("Authorization"); auth != "Bearer dari_test" {
			t.Fatalf("Authorization = %q", auth)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"model_id": "moonshotai/Kimi-K3.1-Pro", "evals": []any{}})
	}))
	defer srv.Close()
	useTestAPIKey(t)

	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", srv.URL, "router", "model", "moonshotai/Kimi-K3.1-Pro"})
	output, err := captureStdoutBytes(t, cmd.Execute)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal(output, &payload); err != nil || payload["model_id"] != "moonshotai/Kimi-K3.1-Pro" {
		t.Fatalf("stdout = %s (%v)", output, err)
	}
}

func TestRouterCompareAsksForBothModelsAtTheirThinkingLevels(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/organizations/current/routing/model-evals/compare" {
			t.Fatalf("%s %s", r.Method, r.URL.Path)
		}
		if got := r.URL.Query().Encode(); got != "a=anthropic%2Fclaude-opus-5-5&b=openai%2Fgpt-6.2-sol&thinking_b=max" {
			t.Fatalf("query = %q", got)
		}
		if auth := r.Header.Get("Authorization"); auth != "Bearer dari_test" {
			t.Fatalf("Authorization = %q", auth)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"summary": map[string]any{"shared": 3}})
	}))
	defer srv.Close()
	useTestAPIKey(t)

	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{
		"--api-url", srv.URL, "router", "compare", "anthropic/claude-opus-5-5", "openai/gpt-6.2-sol", "--thinking-b", "max",
	})
	output, err := captureStdoutBytes(t, cmd.Execute)
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		Summary struct{ Shared int } `json:"summary"`
	}
	if err := json.Unmarshal(output, &payload); err != nil || payload.Summary.Shared != 3 {
		t.Fatalf("stdout = %s (%v)", output, err)
	}
}
