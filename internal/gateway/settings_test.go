package gateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Settings an earlier CLI saved with a routing mode, and a self-hosted gateway
// to route through, still load: the mode and gateway are ignored, and the
// computer gateway's own key and secrets are kept.
func TestSettingsWithAnOldModeStillLoad(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	dir, err := Dir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := `{"mode":"self_hosted","url":"https://gateway.example.com","key":"team","local_key":"dgw_local","provider_keys":{"ANTHROPIC_API_KEY":"saved"}}`
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	settings, ok, err := Load()
	if err != nil || !ok || settings.LocalKey != "dgw_local" || settings.ProviderKeys["ANTHROPIC_API_KEY"] != "saved" {
		t.Fatalf("settings = %+v, %v, %v", settings, ok, err)
	}
	// Saving drops what is no longer kept.
	if err := Save(settings); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "settings.json"))
	for _, gone := range []string{"mode", "self_hosted", "gateway.example.com", "team"} {
		if strings.Contains(string(raw), gone) {
			t.Errorf("saved settings still hold %q: %s", gone, raw)
		}
	}
}
