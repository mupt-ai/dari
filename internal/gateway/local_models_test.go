package gateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestRegisteredLocalModelIsOfferedUntilWithdrawn(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	remove, err := RegisterLocalModel(LocalModel{ID: "local/m", BaseURL: "http://127.0.0.1:1/v1", ContextWindow: 4096, MaxOutputTokens: 1024})
	if err != nil {
		t.Fatal(err)
	}
	p, _ := paths()
	entries, _ := filepath.Glob(filepath.Join(localModelsDir(p), "*.json"))
	if len(entries) != 1 {
		t.Fatalf("entries: %v", entries)
	}
	var entry LocalModel
	data, _ := os.ReadFile(entries[0])
	if err := json.Unmarshal(data, &entry); err != nil || entry.ID != "local/m" || entry.PID != os.Getpid() {
		t.Fatalf("entry %+v: %v", entry, err)
	}
	remove()
	if left, _ := os.ReadDir(localModelsDir(p)); len(left) != 0 {
		t.Fatalf("left behind: %v", left)
	}
}

func TestLocalGatewayIsToldWhereLocalModelsAre(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	cmd, err := command(Settings{LocalKey: "k"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := paths()
	for _, entry := range cmd.Env {
		if entry == "DARI_GATEWAY_LOCAL_MODELS="+localModelsDir(p) {
			return
		}
	}
	t.Fatalf("env: %v", cmd.Env)
}

func TestSecondEngineAtAnotherAddressIsRefused(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	remove, err := RegisterLocalModel(LocalModel{ID: "local/a", BaseURL: "http://127.0.0.1:1/v1"})
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	if same, err := RegisterLocalModel(LocalModel{ID: "local/a", BaseURL: "http://127.0.0.1:1/v1"}); err != nil {
		t.Fatalf("a launch sharing the engine: %v", err)
	} else {
		same()
	}
	if _, err := RegisterLocalModel(LocalModel{ID: "local/b", BaseURL: "http://127.0.0.1:2/v1"}); err == nil {
		t.Fatal("another engine was offered beside the first")
	}
}
