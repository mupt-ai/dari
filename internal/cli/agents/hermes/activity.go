package hermes

import (
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"github.com/mupt-ai/dari/internal/cli/agents"
	"gopkg.in/yaml.v3"
)

const activityPlugin = "dari-activity"

//go:embed activity.py
var activityCode []byte

func activityFiles() map[string][]byte {
	return map[string][]byte{"__init__.py": activityCode, "plugin.yaml": []byte("name: dari-activity\nversion: 1.0.0\ndescription: Attach Activity metadata to Dari requests\n")}
}

type activitySetup struct {
	HadPlugins     bool `json:"had_plugins"`
	HadEnabled     bool `json:"had_enabled"`
	AlreadyEnabled bool `json:"already_enabled"`
}

// Install only the files owned by Dari. Refuse to replace another plugin.
func installActivity(dir string, root *yaml.Node, saved *savedSetup) error {
	plugins := lookup(root, "plugins")
	if plugins != nil && plugins.Kind != yaml.MappingNode {
		return fmt.Errorf("Hermes plugins is not a mapping")
	}
	hadPlugins := plugins != nil
	plugins = mapping(root, "plugins")
	var enabled []string
	if v := lookup(plugins, "enabled"); v != nil {
		if err := v.Decode(&enabled); err != nil {
			return err
		}
	}
	path := filepath.Join(dir, "plugins", activityPlugin)
	if err := agents.InstallPluginFiles(path, activityFiles(), saved.Activity != nil); err != nil {
		return err
	}
	if saved.Activity == nil {
		saved.Activity = &activitySetup{HadPlugins: hadPlugins, HadEnabled: lookup(plugins, "enabled") != nil, AlreadyEnabled: slices.Contains(enabled, activityPlugin)}
	}
	for _, v := range enabled {
		if v == activityPlugin {
			return nil
		}
	}
	return set(plugins, "enabled", append(enabled, activityPlugin))
}

func removeActivity(dir string, root *yaml.Node, saved *activitySetup) error {
	if saved == nil {
		return nil
	}
	plugins := lookup(root, "plugins")
	if v := lookup(plugins, "enabled"); v != nil && v.Kind == yaml.SequenceNode && !saved.AlreadyEnabled {
		for i, entry := range v.Content {
			if entry.Value == activityPlugin {
				v.Content = append(v.Content[:i], v.Content[i+1:]...)
				break
			}
		}
		if len(v.Content) == 0 && !saved.HadEnabled {
			remove(plugins, "enabled")
		}
		if len(plugins.Content) == 0 && !saved.HadPlugins {
			remove(root, "plugins")
		}
	}
	path := filepath.Join(dir, "plugins", activityPlugin)
	for name, data := range activityFiles() {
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
	// Python caches this plugin on import. Remove only its bytecode, not
	// other files a user may have added to the plugin directory.
	cache := filepath.Join(path, "__pycache__")
	if info, err := os.Lstat(cache); err == nil && info.IsDir() {
		entries, err := os.ReadDir(cache)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			owned, _ := filepath.Match("__init__.cpython-*.pyc", entry.Name())
			if owned && entry.Type().IsRegular() {
				if err := os.Remove(filepath.Join(cache, entry.Name())); err != nil {
					return err
				}
			}
		}
		_ = os.Remove(cache)
	}
	_ = os.Remove(path)
	return nil
}
