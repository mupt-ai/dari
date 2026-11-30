package agents

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// InstallPluginFiles can resume an interrupted install. Without a setup record,
// only adopt files that already match our plugin, never another user's code.
func InstallPluginFiles(dir string, files map[string][]byte, recorded bool) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("not a plugin directory: %s", dir)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		want, ok := files[entry.Name()]
		if !ok {
			if recorded || (entry.Name() == "__pycache__" && entry.IsDir()) {
				continue
			}
			return fmt.Errorf("unexpected file in plugin directory: %s", entry.Name())
		}
		path := filepath.Join(dir, entry.Name())
		if !entry.Type().IsRegular() {
			return fmt.Errorf("not a regular plugin file: %s", path)
		}
		if !recorded {
			body, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if !bytes.Equal(body, want) {
				return fmt.Errorf("refusing to replace existing plugin file: %s", path)
			}
		}
	}
	for name, data := range files {
		path := filepath.Join(dir, name)
		old, err := os.ReadFile(path)
		if err == nil && bytes.Equal(old, data) {
			continue
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		// Stage outside the plugin directory so an interrupted write is not mistaken for user code on retry.
		tmp, err := os.CreateTemp(filepath.Dir(dir), ".dari-plugin-*")
		if err != nil {
			return err
		}
		defer os.Remove(tmp.Name())
		_, writeErr := tmp.Write(data)
		closeErr := tmp.Close()
		if err := errors.Join(writeErr, closeErr); err != nil {
			return err
		}
		if err := os.Rename(tmp.Name(), path); err != nil {
			return err
		}
	}
	return nil
}
