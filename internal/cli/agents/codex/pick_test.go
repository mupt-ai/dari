package codex

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// What Codex's TUI sends its app-server when /model saves a pick.
const savePick = `{"id":"tui-config-write-1","method":"config/batchWrite","params":{"edits":[` +
	`{"keyPath":"model","value":"dari/model/openai/gpt-6-luna","mergeStrategy":"replace"},` +
	`{"keyPath":"model_reasoning_effort","value":"low","mergeStrategy":"replace"},` +
	`{"keyPath":"tui.theme","value":"dark","mergeStrategy":"replace"}],"filePath":null,"expectedVersion":null,"reloadUserConfig":true}}`

func savedEdits(t *testing.T, message []byte) []string {
	t.Helper()
	var request struct {
		ID     string `json:"id"`
		Params struct {
			Edits []struct {
				KeyPath string `json:"keyPath"`
			} `json:"edits"`
			ReloadUserConfig bool `json:"reloadUserConfig"`
		} `json:"params"`
	}
	if err := json.Unmarshal(message, &request); err != nil {
		t.Fatal(err)
	}
	if request.ID != "tui-config-write-1" || !request.Params.ReloadUserConfig {
		t.Fatalf("the rest of the request changed: %s", message)
	}
	var keys []string
	for _, edit := range request.Params.Edits {
		keys = append(keys, edit.KeyPath)
	}
	return keys
}

// A /model pick in a `dari codex` session never reaches config.toml, where
// plain `codex` would ask OpenAI for it; the next launch still starts on it,
// at the reasoning effort picked with it.
func TestModelPickStaysOutOfCodexConfig(t *testing.T) {
	home := t.TempDir()
	if got := savedEdits(t, keepPick(home, []byte(savePick))); strings.Join(got, ",") != "tui.theme" {
		t.Fatalf("edits Codex saves = %v", got)
	}
	if got := SavedModel(home); got != "dari/model/openai/gpt-6-luna" {
		t.Fatalf("SavedModel = %q", got)
	}
	command := agents.Command{}
	models := agents.Models{Routing: true, Enabled: []string{"openai/gpt-6-luna"}, Saved: SavedModel(home)}
	Configure(&command, "http://127.0.0.1:7340/rtr_1", models, savedEffort(home))
	args := strings.Join(command.Args, " ")
	for _, want := range []string{`model="dari/model/openai/gpt-6-luna"`, `model_reasoning_effort="low"`} {
		if !strings.Contains(args, want) {
			t.Fatalf("launch args %q lack %s", args, want)
		}
	}

	other := `{"id":1,"method":"thread/start","params":{"model":"dari/routing"}}`
	if got := string(keepPick(home, []byte(other))); got != other {
		t.Fatalf("another request changed: %s", got)
	}
}

// Where `codex` itself routes through Dari, the pick is its config's to keep.
func TestModelPickStaysInSetUpCodexConfig(t *testing.T) {
	home := t.TempDir()
	if err := Setup(home, "http://127.0.0.1:7340", "dgw", "dari/routing", []byte(`{"models":[]}`), "", false, false); err != nil {
		t.Fatal(err)
	}
	if got := string(keepPick(home, []byte(savePick))); got != savePick {
		t.Fatalf("request changed: %s", got)
	}
}

// A pick an earlier session left in config.toml moves out at the next launch.
func TestSavedModelMovesADariPickOutOfCodexConfig(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, "config.toml")
	config := "model = \"dari/model/a/b\"\nmodel_reasoning_effort = \"high\"\n\n[tui]\ntheme = \"dark\"\n"
	if err := os.WriteFile(path, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if got := SavedModel(home); got != "dari/model/a/b" {
			t.Fatalf("SavedModel = %q", got)
		}
	}
	left, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if want := "model_reasoning_effort = \"high\"\n\n[tui]\ntheme = \"dark\"\n"; string(left) != want {
		t.Fatalf("config.toml = %q", left)
	}

	// The user's own model is theirs.
	if err := os.WriteFile(path, []byte("model = \"gpt-6.2-sol\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	SavedModel(home)
	if left, _ := os.ReadFile(path); string(left) != "model = \"gpt-6.2-sol\"\n" {
		t.Fatalf("config.toml = %q", left)
	}
}
