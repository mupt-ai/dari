package cli

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/mupt-ai/dari/internal/state"
)

// savedLocal is what a user chose in local setup. Every later launch uses it
// until they change it; no file means this Mac's suggestion.
type savedLocal struct {
	ContextWindow int    `json:"context_window"`
	Weights       string `json:"weights"`
}

func savedLocalPath() (string, error) {
	path, err := state.Path()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(path), "local.json"), nil
}

func loadSavedLocal(model string) (savedLocal, bool) {
	path, err := savedLocalPath()
	if err != nil {
		return savedLocal{}, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return savedLocal{}, false
	}
	var all map[string]savedLocal
	if json.Unmarshal(data, &all) != nil {
		return savedLocal{}, false
	}
	s, ok := all[model]
	return s, ok && s.ContextWindow > 0
}

func saveLocal(model string, s savedLocal) error {
	path, err := savedLocalPath()
	if err != nil {
		return err
	}
	all := map[string]savedLocal{}
	if data, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(data, &all)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	all[model] = s
	data, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
