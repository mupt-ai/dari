package agents

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
)

// pickFile, beside an agent's settings, holds the user's Dari model pick and
// the default of their own that it stood in for.
const pickFile = "dari-model.json"

// KeepPick is the user's last Dari model pick in an agent whose /model saves
// it as the default in the agent's own JSON settings, or "".
//
// There the agent run directly, which does not route through Dari, would
// start on a model its provider does not have. So a pick found in the
// settings at path (dariModel names it, or "" when the default is not
// Dari's) moves to pickFile, and keys, the settings that hold the default,
// go back to the user's own values, which are noted each time they are seen.
func KeepPick(path string, keys []string, dariModel func(settings map[string]any) string) string {
	settings, pick, ok := readPick(path)
	if !ok {
		return ""
	}
	pickPath := filepath.Join(filepath.Dir(path), pickFile)
	own, _ := pick["own"].(map[string]any)
	model := dariModel(settings)
	if model == "" {
		seen := map[string]any{}
		for _, key := range keys {
			if value, ok := settings[key]; ok {
				seen[key] = value
			}
		}
		if len(seen)+len(own) > 0 && !reflect.DeepEqual(seen, own) {
			pick["own"] = seen
			_ = writePickJSON(pickPath, pick)
		}
		saved, _ := pick["model"].(string)
		return saved
	}
	pick["model"] = model
	// The pick first: taken out of the settings without it, it would be lost.
	if writePickJSON(pickPath, pick) == nil {
		restoreOwn(path, settings, keys, own)
	}
	return model
}

// ForgetPick drops the pick, for a switch back to the agent's default model
// in a Dari session. The agent cleared its default with it, which goes back
// to the user's own.
func ForgetPick(path string, keys []string) {
	settings, pick, ok := readPick(path)
	if !ok {
		return
	}
	delete(pick, "model")
	_ = writePickJSON(filepath.Join(filepath.Dir(path), pickFile), pick)
	for _, key := range keys {
		if _, set := settings[key]; set {
			return
		}
	}
	if own, _ := pick["own"].(map[string]any); len(own) > 0 {
		restoreOwn(path, settings, keys, own)
	}
}

func restoreOwn(path string, settings map[string]any, keys []string, own map[string]any) {
	for _, key := range keys {
		if value, ok := own[key]; ok {
			settings[key] = value
		} else {
			delete(settings, key)
		}
	}
	_ = writePickJSON(path, settings)
}

func readPick(path string) (settings, pick map[string]any, ok bool) {
	settings, err := readPickJSON(path)
	if err != nil {
		return nil, nil, false
	}
	pick, err = readPickJSON(filepath.Join(filepath.Dir(path), pickFile))
	return settings, pick, err == nil
}

func readPickJSON(path string) (map[string]any, error) {
	value := map[string]any{}
	body, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return value, nil
	}
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	return value, decoder.Decode(&value)
}

func writePickJSON(path string, value map[string]any) error {
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		return err
	}
	temp := path + ".dari-tmp"
	if err := os.WriteFile(temp, body.Bytes(), 0o600); err != nil {
		return err
	}
	return os.Rename(temp, path)
}
