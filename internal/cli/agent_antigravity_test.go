package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// fakeAgy records each launch's environment and arguments.
func fakeAgy(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake agent executable is a shell script")
	}
	dir := t.TempDir()
	record := filepath.Join(dir, "launch.txt")
	script := filepath.Join(dir, "agy")
	body := `#!/bin/sh
env > "` + record + `"
for arg in "$@"; do printf 'ARG %s\n' "$arg" >> "` + record + `"; done
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DARI_AGY_PATH", script)
	return record
}

// A launch makes its proxy to the router Antigravity CLI's model gateway,
// draws Dari's status line, and keeps the user's own --settings and model
// pick.
func TestAgyLaunch(t *testing.T) {
	routing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/organizations/current/credentials" {
			_, _ = io.WriteString(w, `{"credentials":[]}`)
			return
		}
		if r.Header.Get("x-dari-client-harness") != "antigravity" {
			t.Errorf("model list harness = %q", r.Header.Get("x-dari-client-harness"))
		}
		_, _ = io.WriteString(w, `{"models":[{"slug":"dari/model/google/gemini-3-pro"},{"slug":"dari/model/anthropic/claude-opus-5-5"}]}`)
	}))
	defer routing.Close()
	routingServedBy(t, routing)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/organizations/current/api-keys":
			_, _ = io.WriteString(w, `{"api_key":"route_a"}`)
		case "/v1/organizations/current/routers":
			_, _ = io.WriteString(w, `{"routers":[{"id":"rtr_a","name":"Test"}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer api.Close()
	signInToTwoOrgs(t, api.URL)
	home := t.TempDir()
	t.Setenv("HOME", home)
	record := fakeAgy(t)
	userSettings := filepath.Join(t.TempDir(), "user.json")
	if err := os.WriteFile(userSettings, []byte(`{"editor":"vim","modelProvider":"vertex"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (map[string]string, []string) {
		t.Helper()
		os.Remove(record)
		var stderr strings.Builder
		launch := agentLaunch{name: "agy", args: append([]string{"--router", "rtr_a"}, args...)}
		if code := runAgentLaunch(context.Background(), launch, strings.NewReader(""), io.Discard, &stderr); code != 0 {
			t.Fatalf("launch %q: exit %d, stderr %q", args, code, stderr.String())
		}
		return readLaunchRecord(t, record)
	}
	settingsOf := func(args []string) map[string]any {
		t.Helper()
		at := slices.Index(args, "--settings")
		if at < 0 || slices.Index(args[at+1:], "--settings") >= 0 {
			t.Fatalf("want one --settings in %q", args)
		}
		var settings map[string]any
		if err := json.Unmarshal([]byte(args[at+1]), &settings); err != nil {
			t.Fatal(err)
		}
		return settings
	}

	env, args := run("-p", "hi")
	// The launch's proxy, which forwards to the router.
	if !strings.HasPrefix(env["AGY_LLM_GATEWAY_URL"], "http://127.0.0.1:") || env["AGY_LLM_GATEWAY_API_KEY"] != "route_a" {
		t.Errorf("env = %q, %q", env["AGY_LLM_GATEWAY_URL"], env["AGY_LLM_GATEWAY_API_KEY"])
	}
	settings := settingsOf(args)
	if line, _ := settings["statusLine"].(map[string]any); !strings.Contains(fmt.Sprint(line["command"]), "agent-status --antigravity") || line["stack_with_default"] != true {
		t.Errorf("status line = %v", settings["statusLine"])
	}
	at := slices.Index(args, "--settings")
	if want := []string{"-p", "hi", "--model", "dari/model/google/gemini-3-pro"}; !slices.Equal(slices.Delete(slices.Clone(args), at, at+2), want) {
		t.Errorf("args = %q, want %q around --settings", args, want)
	}

	// The user's settings and model stay.
	_, args = run("--settings", userSettings, "--model", "dari/model/anthropic/claude-opus-5-5", "-p", "hi")
	settings = settingsOf(args)
	if settings["editor"] != "vim" || settings["modelProvider"] != "vertex" || settings["statusLine"] == nil {
		t.Errorf("merged settings = %v", settings)
	}
	if strings.Count(strings.Join(args, " "), "--model") != 1 || !slices.Contains(args, "dari/model/anthropic/claude-opus-5-5") {
		t.Errorf("args = %q", args)
	}

	// Antigravity CLI returns by itself to the model and thinking level last
	// picked in /model, which it saves by the name its menu shows. A launch
	// names the default model only when the router lists no such model.
	saved := filepath.Join(home, ".gemini", "antigravity-cli", "settings.json")
	if err := os.MkdirAll(filepath.Dir(saved), 0o755); err != nil {
		t.Fatal(err)
	}
	for pick, want := range map[string]string{
		"anthropic/claude-opus-5-5 (High)": "",
		"anthropic/claude-opus-5-5":        "",
		"Dari Routing":                     "dari/model/google/gemini-3-pro",
		"Gemini 3.1 Pro (High)":            "dari/model/google/gemini-3-pro",
	} {
		if err := os.WriteFile(saved, []byte(`{"model":"`+pick+`"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		_, args = run("-p", "hi")
		if at := slices.Index(args, "--model"); (want == "") != (at < 0) || (at >= 0 && args[at+1] != want) {
			t.Errorf("saved %q: args = %q, want model %q", pick, args, want)
		}
	}

	// Antigravity CLI's own subcommands take no session flags, and still
	// reach the router.
	env, args = run("models")
	if !slices.Equal(args, []string{"models"}) || !strings.HasPrefix(env["AGY_LLM_GATEWAY_URL"], "http://127.0.0.1:") {
		t.Errorf("subcommand args = %q, gateway %q", args, env["AGY_LLM_GATEWAY_URL"])
	}
}
