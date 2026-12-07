package muse

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// SettingsPath is Muse Code's own settings file.
func SettingsPath() (string, error) {
	if dir := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); dir != "" {
		return filepath.Join(dir, "muse", "settings.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("find home directory: %w", err)
	}
	return filepath.Join(home, ".config", "muse", "settings.json"), nil
}

// SavedModel is the user's last Dari pick in Muse Code's /model, or "".
// /model saves a pick as Muse Code's default model, where plain `muse` would
// ask Meta for it; see agents.KeepPick.
func SavedModel(settingsPath string) string {
	return agents.KeepPick(settingsPath, []string{"model"}, func(settings map[string]any) string {
		if model, _ := settings["model"].(string); strings.HasPrefix(model, "dari/") {
			return model
		}
		return ""
	})
}

// keepPick moves a pick the session saved out of Muse Code's settings.
func keepPick() {
	if path, err := SettingsPath(); err == nil {
		SavedModel(path)
	}
}
