package grok

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSetupRoutesSharedCLIAndDesktopConfigAndRemoveRestoresDefault(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	before := "[models]\ndefault = \"grok-code-fast-1\"\n\n[ui]\ntheme = \"dark\"\n"
	if err := os.WriteFile(path, []byte(before), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Setup(dir, "https://routing.example/router", "routing-key", "anthropic/sonnet"); err != nil {
		t.Fatal(err)
	}
	config, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	got := string(config)
	for _, want := range []string{
		"default = \"dari\"",
		"[model.dari]",
		"model = \"anthropic/sonnet\"",
		"base_url = \"https://routing.example/router/v1\"",
		"api_key = \"routing-key\"",
		"api_backend = \"chat_completions\"",
		`extra_headers = { "x-dari-client-harness" = "grok_build" }`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("config missing %q:\n%s", want, got)
		}
	}
	if !IsSetUp(dir) {
		t.Fatal("setup was not detected")
	}
	removed, err := RemoveSetup(dir)
	if err != nil || !removed {
		t.Fatalf("RemoveSetup() = %v, %v", removed, err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != before {
		t.Fatalf("config after remove =\n%s\nwant =\n%s", after, before)
	}
}

func TestRemoveLeavesUnconfiguredFileAlone(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	before := "[models]\ndefault = \"grok-build\""
	if err := os.WriteFile(path, []byte(before), 0o600); err != nil {
		t.Fatal(err)
	}
	if removed, err := RemoveSetup(dir); err != nil || removed {
		t.Fatalf("RemoveSetup() = %v, %v", removed, err)
	}
	if after, err := os.ReadFile(path); err != nil || string(after) != before {
		t.Fatalf("unconfigured file changed: %q, %v", after, err)
	}
}

func TestRemoveKeepsSettingsAddedToModelsTable(t *testing.T) {
	dir := t.TempDir()
	if err := Setup(dir, "https://routing.example", "key", "model-a"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.toml")
	config, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	withSearch := strings.Replace(string(config), "[models]\n", "[models]\nweb_search = \"grok-4.7\"\n", 1)
	if err := os.WriteFile(path, []byte(withSearch), 0o600); err != nil {
		t.Fatal(err)
	}
	if removed, err := RemoveSetup(dir); err != nil || !removed {
		t.Fatalf("RemoveSetup() = %v, %v", removed, err)
	}
	if after, err := os.ReadFile(path); err != nil || string(after) != "[models]\nweb_search = \"grok-4.7\"\n" {
		t.Fatalf("user's models table was not preserved: %q, %v", after, err)
	}
}

func TestSetupCreatesModelsTableAndCanBeRepeated(t *testing.T) {
	dir := t.TempDir()
	if err := Setup(dir, "https://routing.example", "key", "model-a"); err != nil {
		t.Fatal(err)
	}
	if err := Setup(dir, "https://routing.example", "key-2", "model-b"); err != nil {
		t.Fatal(err)
	}
	config, err := os.ReadFile(filepath.Join(dir, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(config), "[models]") != 1 || strings.Count(string(config), "[model.dari]") != 1 || strings.Contains(string(config), "key\"") {
		t.Fatalf("repeated setup left duplicate or stale config:\n%s", config)
	}
	if removed, err := RemoveSetup(dir); err != nil || !removed {
		t.Fatalf("RemoveSetup() = %v, %v", removed, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "config.toml")); !os.IsNotExist(err) {
		t.Fatalf("empty config remains after removing setup: %v", err)
	}
}
