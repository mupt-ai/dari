package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/internal/inference"
)

// localPlan is what this computer runs a local model with, chosen from the
// model's manifest so nobody has to pick a context window or quantization.
type localPlan struct {
	chip    string
	memory  uint64
	setting inference.Setting
}

func planLocal(model inference.Model) (localPlan, error) {
	chip, memory, ok := thisMac()
	if !ok {
		return localPlan{}, errors.New("local models run on Apple silicon Macs only")
	}
	setting, ok := model.For(memory)
	if !ok {
		return localPlan{}, fmt.Errorf("%s needs a Mac with at least %d GB of memory; this one has %d GB", model.Name, model.Settings[0].MemoryGB, memory>>30)
	}
	return localPlan{chip, memory, setting}, nil
}

func localModel(name string) (inference.Model, error) {
	models, err := inference.Models()
	if err != nil {
		return inference.Model{}, err
	}
	for _, m := range models {
		if m.Name == name {
			return m, nil
		}
	}
	return inference.Model{}, fmt.Errorf("unknown local model: %s", name)
}

// localModelDir is where the engine's downloader keeps a model's files.
func localModelDir(model inference.Model) (string, bool) {
	hub := os.Getenv("HF_HUB_CACHE")
	if hub == "" {
		home := os.Getenv("HF_HOME")
		if home == "" {
			dir, err := os.UserHomeDir()
			if err != nil {
				return "", false
			}
			home = filepath.Join(dir, ".cache", "huggingface")
		}
		hub = filepath.Join(home, "hub")
	}
	return filepath.Join(hub, "models--"+strings.ReplaceAll(model.Repository, "/", "--")), true
}

// localInstalled reports whether the model's weights are in the cache the
// engine reads; a wrong guess only changes the picker's wording.
func localInstalled(model inference.Model) bool {
	dir, ok := localModelDir(model)
	if !ok {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, "snapshots", model.Revision))
	return err == nil
}

// describe is the setting on one line, for the pages that show it.
func (p localPlan) describe() string {
	return fmt.Sprintf("Set for your %s with %d GB: %dK context, %s weights.", strings.TrimPrefix(p.chip, "Apple "), p.memory>>30, p.setting.ContextWindow/1024, strings.ToLower(weightsLabel(p.setting.Weights)))
}
