package claude

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

func writeSettings(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// Every launch writes Dari into Claude Code's settings so `claude` itself
// routes through Dari; the user's own values come back on removal.
func TestCLISetupRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	writeSettings(t, path, `{"model":"opus","theme":"dark","env":{"ANTHROPIC_API_KEY":"sk-user","OTHER":"1"}}`)
	models := agents.Models{Enabled: []string{"anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"}}

	if err := CLISetup(path, "", "https://routing.dari.dev", "dak_1", models); err != nil {
		t.Fatalf("first setup: %v", err)
	}
	settings, _ := readJSON(path)
	env := settings["env"].(map[string]any)
	if settings["model"] != "dari/model/anthropic/claude-sonnet-5-5" || env["ANTHROPIC_BASE_URL"] != "https://routing.dari.dev" ||
		env["ANTHROPIC_AUTH_TOKEN"] != "dak_1" || env["ANTHROPIC_API_KEY"] != "" || env["OTHER"] != "1" {
		t.Fatalf("settings after setup = %v", settings)
	}
	if settings["modelPicker"] == nil || settings["statusLine"] == nil || settings["theme"] != "dark" {
		t.Fatalf("settings after setup = %v", settings)
	}

	// The next launch (say, after switching to a local gateway) refreshes the
	// values but keeps the record of the user's originals.
	models.Saved = "dari/model/anthropic/claude-opus-5-5"
	if err := CLISetup(path, "", "http://127.0.0.1:7340", "dgw_local", models); err != nil {
		t.Fatalf("second setup: %v", err)
	}
	settings, _ = readJSON(path)
	if settings["model"] != "dari/model/anthropic/claude-opus-5-5" || settings["env"].(map[string]any)["ANTHROPIC_AUTH_TOKEN"] != "dgw_local" {
		t.Fatalf("settings after refresh = %v", settings)
	}

	removed, err := RemoveCLISetup(path)
	if err != nil || !removed {
		t.Fatalf("remove = %v, %v", removed, err)
	}
	settings, _ = readJSON(path)
	env = settings["env"].(map[string]any)
	if settings["model"] != "opus" || env["ANTHROPIC_API_KEY"] != "sk-user" || env["OTHER"] != "1" || env["ANTHROPIC_BASE_URL"] != nil {
		t.Fatalf("settings after remove = %v", settings)
	}
	if settings["modelPicker"] != nil || settings["statusLine"] != nil || settings["theme"] != "dark" {
		t.Fatalf("settings after remove = %v", settings)
	}
	if removed, _ := RemoveCLISetup(path); removed {
		t.Fatal("a second removal found a setup")
	}
}

// A status line the user set before Dari stays theirs.
func TestCLISetupKeepsTheUsersStatusLine(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	writeSettings(t, path, `{"statusLine":{"type":"command","command":"my-status"}}`)
	if err := CLISetup(path, "", "https://routing.dari.dev", "dak_1", agents.Models{Routing: true}); err != nil {
		t.Fatal(err)
	}
	settings, _ := readJSON(path)
	if settings["statusLine"].(map[string]any)["command"] != "my-status" {
		t.Fatalf("statusLine = %v", settings["statusLine"])
	}
}

// A Dari model saved before setup (by /model in a `dari claude` session) is
// not restored: plain `claude` would ask Anthropic for it.
func TestRemoveCLISetupDropsADariModel(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	writeSettings(t, path, `{"model":"dari/model/anthropic/claude-opus-5-5"}`)
	if err := CLISetup(path, "", "https://routing.dari.dev", "dak_1", agents.Models{Routing: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := RemoveCLISetup(path); err != nil {
		t.Fatal(err)
	}
	if settings, _ := readJSON(path); settings["model"] != nil {
		t.Fatalf("model = %v", settings["model"])
	}
}

// A /model pick in a `dari claude` session lands in Claude Code's settings as
// its default model. It moves out, so plain `claude` starts on the user's own
// default, and the next launch still starts on the pick.
func TestSavedModelKeepsTheDariPickOutOfClaudeSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if SavedModel(path) != "" {
		t.Fatal("missing settings have a saved model")
	}
	defaultModel := func() any {
		t.Helper()
		settings, err := readJSON(path)
		if err != nil {
			t.Fatal(err)
		}
		return settings["model"]
	}
	const pick = "dari/model/anthropic/claude-opus-5-5"

	writeSettings(t, path, `{"model":"sonnet","theme":"dark"}`)
	if got := SavedModel(path); got != "" {
		t.Fatalf("SavedModel = %q before any Dari pick", got)
	}
	writeSettings(t, path, `{"model":"`+pick+`","theme":"dark"}`)
	if got := SavedModel(path); got != pick {
		t.Fatalf("SavedModel = %q", got)
	}
	if got := defaultModel(); got != "sonnet" {
		t.Fatalf("plain claude's default = %v, want the user's own", got)
	}
	if got := SavedModel(path); got != pick {
		t.Fatalf("SavedModel = %q on the next launch", got)
	}

	// Without a default of their own, plain `claude` gets Claude Code's.
	writeSettings(t, path, `{"theme":"dark"}`)
	SavedModel(path)
	writeSettings(t, path, `{"model":"dari/routing","theme":"dark"}`)
	if got := SavedModel(path); got != "dari/routing" {
		t.Fatalf("SavedModel = %q", got)
	}
	if got := defaultModel(); got != nil {
		t.Fatalf("plain claude's default = %v, want none", got)
	}
}

// Where `claude` itself routes through Dari, the pick stays its default.
func TestSavedModelStaysInSetUpClaudeSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := CLISetup(path, "", "https://routing.dari.dev", "dak_1", agents.Models{Routing: true}); err != nil {
		t.Fatal(err)
	}
	if got := SavedModel(path); got != "dari/routing" {
		t.Fatalf("SavedModel = %q", got)
	}
	if settings, _ := readJSON(path); settings["model"] != "dari/routing" {
		t.Fatalf("model = %v", settings["model"])
	}
}

// fakeClaude is a Claude Code whose `auth status` reports authMethod.
func fakeClaude(t *testing.T, authMethod string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake Claude Code is a shell script")
	}
	path := filepath.Join(t.TempDir(), "claude")
	body := "#!/bin/sh\necho '{\"loggedIn\":true,\"authMethod\":\"" + authMethod + "\"}'\n"
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// Signed in to claude.ai, the key goes in a custom Authorization header so
// Claude Code keeps the login for connectors and Artifacts; otherwise it is the
// auth token. The user's own custom headers survive both and come back on removal.
func TestCLISetupKeepsTheClaudeAILogin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	writeSettings(t, path, `{"env":{"ANTHROPIC_CUSTOM_HEADERS":"X-Team: core\nAuthorization: Bearer theirs"}}`)
	models := agents.Models{Routing: true}

	if err := CLISetup(path, fakeClaude(t, "claude.ai"), "https://routing.dari.dev", "dak_1", models); err != nil {
		t.Fatal(err)
	}
	settings, _ := readJSON(path)
	env := settings["env"].(map[string]any)
	if env["ANTHROPIC_AUTH_TOKEN"] != "" || env["ANTHROPIC_API_KEY"] != "" ||
		env["ANTHROPIC_CUSTOM_HEADERS"] != "X-Team: core\nAuthorization: Bearer dak_1" {
		t.Fatalf("env with a claude.ai login = %v", env)
	}

	if err := CLISetup(path, fakeClaude(t, "oauth_token"), "https://routing.dari.dev", "dak_2", models); err != nil {
		t.Fatal(err)
	}
	settings, _ = readJSON(path)
	env = settings["env"].(map[string]any)
	if env["ANTHROPIC_AUTH_TOKEN"] != "dak_2" || env["ANTHROPIC_CUSTOM_HEADERS"] != "X-Team: core" {
		t.Fatalf("env without a claude.ai login = %v", env)
	}

	if _, err := RemoveCLISetup(path); err != nil {
		t.Fatal(err)
	}
	settings, _ = readJSON(path)
	if got := settings["env"].(map[string]any)["ANTHROPIC_CUSTOM_HEADERS"]; got != "X-Team: core\nAuthorization: Bearer theirs" {
		t.Fatalf("custom headers after remove = %q", got)
	}
}

// Setup adds a session-start hook that starts this computer's gateway, beside
// the user's own hooks, once however often it reruns; removal takes only it.
func TestCLISetupAddsTheGatewayHookAmongTheUsersHooks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	writeSettings(t, path, `{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"mine"}]}],"Stop":[{"hooks":[{"type":"command","command":"bell"}]}]}}`)
	for range 2 {
		if err := CLISetup(path, "", "http://127.0.0.1:7340/rtr_1", "dgw_local", agents.Models{Routing: true}); err != nil {
			t.Fatal(err)
		}
	}
	commands := func() []string {
		settings, _ := readJSON(path)
		hooks, _ := settings["hooks"].(map[string]any)
		var found []string
		for _, entry := range hooks["SessionStart"].([]any) {
			for _, hook := range entry.(map[string]any)["hooks"].([]any) {
				found = append(found, hook.(map[string]any)["command"].(string))
			}
		}
		if hooks["Stop"] == nil {
			t.Fatalf("the user's Stop hook is gone: %v", hooks)
		}
		return found
	}
	if got := commands(); len(got) != 2 || got[0] != "mine" || !strings.HasSuffix(got[1], " agent-hook --claude") {
		t.Fatalf("SessionStart commands after setup = %q", got)
	}
	if _, err := RemoveCLISetup(path); err != nil {
		t.Fatal(err)
	}
	if got := commands(); len(got) != 1 || got[0] != "mine" {
		t.Fatalf("SessionStart commands after removal = %q", got)
	}
}

// With no hooks of the user's, removal leaves none behind.
func TestRemoveCLISetupLeavesNoEmptyHooks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	writeSettings(t, path, `{"theme":"dark"}`)
	if err := CLISetup(path, "", "https://routing.dari.dev", "dak_1", agents.Models{Routing: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := RemoveCLISetup(path); err != nil {
		t.Fatal(err)
	}
	if settings, _ := readJSON(path); settings["hooks"] != nil {
		t.Fatalf("hooks after removal = %v", settings["hooks"])
	}
}
