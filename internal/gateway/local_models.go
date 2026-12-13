package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// LocalModel is a model an engine on this computer serves. The gateway lists
// it with its router's own models for as long as the launch that registered
// it runs, and serves it from the engine.
type LocalModel struct {
	// ID is `local/<model>`.
	ID              string   `json:"id"`
	BaseURL         string   `json:"baseUrl"`
	ContextWindow   int      `json:"contextWindow"`
	MaxOutputTokens int      `json:"maxOutputTokens"`
	Input           []string `json:"input"`
	Thinking        []string `json:"thinking"`
	// PID is the launch's process: the gateway forgets a model whose launch
	// died without unregistering it.
	PID   int  `json:"pid"`
	Share bool `json:"share,omitempty"`
}

func localModelsDir(p localPaths) string { return filepath.Join(filepath.Dir(p.db), "local-models") }

// RegisterLocalModel offers the model through the local gateway and returns
// what withdraws it. Gateways read the directory on every request, so one
// already running offers it at once, once it is a build that reads it.
func RegisterLocalModel(model LocalModel) (func(), error) {
	p, err := paths()
	if err != nil {
		return nil, err
	}
	dir := localModelsDir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	// One endpoint serves every local model, so another launch's engine at a
	// different address cannot be offered beside this one.
	if other := liveLocalModelElsewhere(dir, model.BaseURL); other != "" {
		return nil, fmt.Errorf("this computer's gateway already offers %s from another engine; quit that launch first", other)
	}
	model.PID = os.Getpid()
	data, err := json.Marshal(model)
	if err != nil {
		return nil, err
	}
	// Written whole and then renamed, so the gateway never reads half an entry.
	file, err := os.CreateTemp(dir, "*.tmp")
	if err != nil {
		return nil, err
	}
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	entry := file.Name()[:len(file.Name())-len(".tmp")] + ".json"
	if err == nil {
		err = os.Rename(file.Name(), entry)
	}
	if err != nil {
		os.Remove(file.Name())
		return nil, err
	}
	return func() { os.Remove(entry) }, nil
}

// liveLocalModelElsewhere names a model a running launch offers from an
// engine at an address other than baseURL, or "".
func liveLocalModelElsewhere(dir, baseURL string) string {
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	for _, file := range files {
		data, err := os.ReadFile(file)
		var entry LocalModel
		if err != nil || json.Unmarshal(data, &entry) != nil || entry.BaseURL == baseURL {
			continue
		}
		// Another user's process still runs, as the gateway counts it.
		process, err := os.FindProcess(entry.PID)
		if err != nil {
			continue
		}
		if err := process.Signal(syscall.Signal(0)); err == nil || errors.Is(err, syscall.EPERM) {
			return entry.ID
		}
	}
	return ""
}
