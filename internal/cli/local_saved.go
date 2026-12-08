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
	ContextWindow int    `json:"context_window,omitempty"`
	Weights       string `json:"weights,omitempty"`
	// Default marks the model a bare --local launches.
	Default bool `json:"default,omitempty"`
}

func savedLocalPath() (string, error) {
	path, err := state.Path()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(path), "local.json"), nil
}

func loadAllSavedLocal() (map[string]savedLocal, error) {
	all := map[string]savedLocal{}
	path, err := savedLocalPath()
	if err != nil {
		return all, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return all, nil
	}
	if err != nil {
		return all, err
	}
	_ = json.Unmarshal(data, &all)
	return all, nil
}

func loadSavedLocal(model string) (savedLocal, bool) {
	all, _ := loadAllSavedLocal()
	s, ok := all[model]
	return s, ok && s.ContextWindow > 0
}

// savedDefaultLocal is the model the user chose for a bare --local, if any.
func savedDefaultLocal() string {
	all, _ := loadAllSavedLocal()
	for name, s := range all {
		if s.Default {
			return name
		}
	}
	return ""
}

func saveLocal(model string, window int, weights string) error {
	return changeSavedLocal(func(all map[string]savedLocal) {
		s := all[model]
		s.ContextWindow, s.Weights = window, weights
		all[model] = s
	})
}

func saveDefaultLocal(model string) error {
	return changeSavedLocal(func(all map[string]savedLocal) {
		for name, s := range all {
			s.Default = false
			all[name] = s
		}
		s := all[model]
		s.Default = true
		all[model] = s
	})
}

func changeSavedLocal(change func(map[string]savedLocal)) error {
	all, err := loadAllSavedLocal()
	if err != nil {
		return err
	}
	change(all)
	for name, s := range all {
		if s == (savedLocal{}) {
			delete(all, name)
		}
	}
	path, err := savedLocalPath()
	if err != nil {
		return err
	}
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
