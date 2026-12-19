package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRouterCommandsUseAPIKeyRoutes(t *testing.T) {
	seen := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "Bearer dari_test" {
			t.Fatalf("Authorization = %q", auth)
		}
		seen[r.Method+" "+r.URL.Path] = true
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/organizations/current/routers":
			_ = json.NewEncoder(w).Encode(map[string]any{"routers": []any{map[string]any{"id": "rtr_123"}}})
		case "/v1/organizations/current/routers/rtr_123":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_123", "name": "Production"})
		default:
			t.Fatalf("unexpected path %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	useTestAPIKey(t)

	for _, args := range [][]string{
		{"--api-url", srv.URL, "router", "list"},
		{"--api-url", srv.URL, "router", "get", "https://routing.dari.dev/rtr_123/chat/completions"},
	} {
		cmd := newRootCmd("dev")
		cmd.SetArgs(args)
		if err := captureStdout(t, func() error { return cmd.Execute() }); err != nil {
			t.Fatalf("dari %v: %v", args, err)
		}
	}

	for _, want := range []string{
		"GET /v1/organizations/current/routers",
		"GET /v1/organizations/current/routers/rtr_123",
	} {
		if !seen[want] {
			t.Fatalf("did not see request %s", want)
		}
	}
}

func TestRouterModelsUsesModelCatalogRoute(t *testing.T) {
	seen := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "Bearer dari_test" {
			t.Fatalf("Authorization = %q", auth)
		}
		seen[r.Method+" "+r.URL.Path] = true
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"groups": []any{}})
	}))
	defer srv.Close()
	useTestAPIKey(t)

	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", srv.URL, "router", "models"})
	if err := captureStdout(t, func() error { return cmd.Execute() }); err != nil {
		t.Fatalf("dari router models: %v", err)
	}
	if !seen["GET /v1/organizations/current/routers/model-catalog"] {
		t.Fatalf("did not see model-catalog request; saw %v", seen)
	}
}

func TestRouterDeleteSkipsConfirmWithYes(t *testing.T) {
	seen := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "Bearer dari_test" {
			t.Fatalf("Authorization = %q", auth)
		}
		seen[r.Method+" "+r.URL.Path] = true
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_123", "deleted_at": "2026-06-12T00:00:00Z"})
	}))
	defer srv.Close()
	useTestAPIKey(t)

	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", srv.URL, "router", "delete", "https://routing.dari.dev/rtr_123/chat/completions", "--yes"})
	if err := captureStdout(t, func() error { return cmd.Execute() }); err != nil {
		t.Fatalf("dari router delete: %v", err)
	}
	if !seen["DELETE /v1/organizations/current/routers/rtr_123"] {
		t.Fatalf("did not see delete request; saw %v", seen)
	}
}

func TestEvalCommandsUseAPIKeyRoutes(t *testing.T) {
	seen := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "Bearer dari_test" {
			t.Fatalf("Authorization = %q", auth)
		}
		seen[r.Method+" "+r.URL.Path] = true
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/organizations/current/evals":
			if models := r.URL.Query()["model"]; len(models) > 0 {
				seen["models "+strings.Join(models, " ")] = true
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"evals": []any{map[string]any{"id": "eval_123"}}})
		case "/v1/organizations/current/evals/eval_123":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "eval_123", "name": "Code quality"})
		default:
			t.Fatalf("unexpected path %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	useTestAPIKey(t)

	for _, args := range [][]string{
		{"--api-url", srv.URL, "eval", "list"},
		{"--api-url", srv.URL, "eval", "list", "--model", "anthropic/claude-fable-5:medium,high", "--model", "openai/gpt-5.6-sol"},
		{"--api-url", srv.URL, "eval", "get", "eval_123"},
	} {
		cmd := newRootCmd("dev")
		cmd.SetArgs(args)
		if err := captureStdout(t, func() error { return cmd.Execute() }); err != nil {
			t.Fatalf("dari %v: %v", args, err)
		}
	}

	for _, want := range []string{
		"GET /v1/organizations/current/evals",
		"models anthropic/claude-fable-5:medium,high openai/gpt-5.6-sol",
		"GET /v1/organizations/current/evals/eval_123",
	} {
		if !seen[want] {
			t.Fatalf("did not see request %s", want)
		}
	}
}
