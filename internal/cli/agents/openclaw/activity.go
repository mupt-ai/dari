package openclaw

import (
	"bytes"
	"context"
	_ "embed"
	"errors"
	"os"
	"path/filepath"
)

//go:embed activity.mjs
var activityCode []byte

const activityPlugin = "dari-activity"

var pluginFiles = map[string][]byte{
	"index.js":             activityCode,
	"openclaw.plugin.json": []byte(`{"id":"dari-activity","providers":["dari"],"configSchema":{"type":"object","properties":{}}}`),
}

// Extensions are discovered under the state directory, even when the user
// keeps openclaw.json elsewhere. Let OpenClaw resolve its profile/home rules.
func pluginPath(ctx context.Context, executable, config string) (string, error) {
	if os.Getenv("OPENCLAW_CONFIG_PATH") != "" {
		path, err := resolveConfigPath(ctx, executable, append(os.Environ(), "OPENCLAW_CONFIG_PATH="))
		if err != nil {
			return "", err
		}
		config = path
	}
	return filepath.Join(filepath.Dir(config), "extensions", activityPlugin), nil
}

func removePlugin(path string) error {
	for name, data := range pluginFiles {
		file := filepath.Join(path, name)
		old, err := os.ReadFile(file)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if bytes.Equal(old, data) {
			if err := os.Remove(file); err != nil {
				return err
			}
		}
	}
	_ = os.Remove(path)
	return nil
}
