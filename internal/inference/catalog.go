// Package inference exposes the shipped engine manifests to the launcher without
// requiring Python, model weights, or a running server on the launching machine.
package inference

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"sort"
)

//go:embed manifests/*.json
var manifests embed.FS

// Model is one entry of an engine manifest.
type Model struct {
	Name       string
	Repository string
	Revision   string
	DownloadGB float64 `json:"download_gb"`
	// Input is what the model reads: "text", and "image" when it sees images.
	Input []string `json:"input"`
	// Weights are the formats the engine serves this model in.
	Weights  []string  `json:"weights"`
	Settings []Setting `json:"settings"`
}

// Setting is what a Mac with at least MemoryGB of memory runs. The engine
// picks from the same rows when it is started without explicit flags.
type Setting struct {
	MemoryGB      int    `json:"memory_gb"`
	ContextWindow int    `json:"context_window"`
	Weights       string `json:"weights"`
	// Warning is shown wherever this setting is: the model fits, barely.
	Warning string `json:"warning"`
}

// For returns the setting for this much memory; false below the first row.
func (m Model) For(memoryBytes uint64) (Setting, bool) {
	var pick Setting
	for _, s := range m.Settings {
		if memoryBytes >= uint64(s.MemoryGB)<<30 {
			pick = s
		}
	}
	return pick, pick.ContextWindow > 0
}

func Models() ([]Model, error) {
	paths, err := fs.Glob(manifests, "manifests/*.json")
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var models []Model
	for _, path := range paths {
		data, err := manifests.ReadFile(path)
		if err != nil {
			return nil, err
		}
		var entries map[string]Model
		if err := json.Unmarshal(data, &entries); err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
		for name, model := range entries {
			if seen[name] {
				return nil, fmt.Errorf("duplicate local model: %s", name)
			}
			seen[name] = true
			model.Name = name
			models = append(models, model)
		}
	}
	sort.Slice(models, func(i, j int) bool { return models[i].Name < models[j].Name })
	return models, nil
}

func ModelNames() ([]string, error) {
	models, err := Models()
	var names []string
	for _, m := range models {
		names = append(names, m.Name)
	}
	return names, err
}
