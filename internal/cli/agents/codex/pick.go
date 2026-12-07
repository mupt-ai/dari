package codex

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// pickFile, in Codex's home, holds the user's Dari pick: the model and
// reasoning effort their last /model saved in a `dari codex` session.
//
// Codex saves a pick as the model in its config.toml, where plain `codex`
// would start on a model OpenAI does not have. So unless `codex` itself
// routes through Dari (Setup), the pick is kept here instead.
const pickFile = "dari-model.json"

type pick struct {
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

func readPick(home string) pick {
	var saved pick
	if body, err := os.ReadFile(filepath.Join(home, pickFile)); err == nil {
		_ = json.Unmarshal(body, &saved)
	}
	return saved
}

func writePick(home string, saved pick) error {
	body, err := json.MarshalIndent(saved, "", "  ")
	if err != nil {
		return err
	}
	return writeConfig(filepath.Join(home, pickFile), string(body)+"\n")
}

// SavedModel is the model the user's last /model saved, or "" when there is
// none. A Dari pick found in config.toml, where a session without Dari's
// status bridge leaves it, moves to pickFile.
func SavedModel(home string) string {
	path := filepath.Join(home, "config.toml")
	config, err := readConfig(path)
	if err != nil {
		return ""
	}
	model, line := configModel(config)
	if strings.Contains(config, setupBegin) {
		return model
	}
	saved := readPick(home)
	if !strings.HasPrefix(model, "dari/") {
		return saved.Model
	}
	saved.Model = model
	if writePick(home, saved) == nil {
		lines := strings.Split(config, "\n")
		_ = writeConfig(path, strings.Join(append(lines[:line], lines[line+1:]...), "\n"))
	}
	return model
}

// savedEffort is the reasoning effort saved with the user's Dari pick.
func savedEffort(home string) string {
	if IsSetUp(home) {
		return ""
	}
	return readPick(home).Effort
}

// configModel is the top-level model in a config.toml and the line it is on.
func configModel(config string) (string, int) {
	for index, line := range strings.Split(config, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") {
			break
		}
		name, value, ok := strings.Cut(trimmed, "=")
		if !ok || strings.TrimSpace(name) != "model" {
			continue
		}
		model, err := strconv.Unquote(strings.TrimSpace(value))
		if err != nil {
			break
		}
		return model, index
	}
	return "", -1
}

// keepPick is a message from Codex's TUI to its app-server, without the
// model and reasoning effort a /model pick would save in config.toml; they
// go to pickFile. Any other message, and every one where `codex` itself
// routes through Dari, is returned as it came.
func keepPick(home string, message []byte) []byte {
	var request map[string]json.RawMessage
	if json.Unmarshal(message, &request) != nil || string(request["method"]) != `"config/batchWrite"` {
		return message
	}
	var params map[string]json.RawMessage
	var edits []json.RawMessage
	if json.Unmarshal(request["params"], &params) != nil || json.Unmarshal(params["edits"], &edits) != nil {
		return message
	}
	// A write to a file the TUI names is not the user's config.toml.
	if path := string(params["filePath"]); path != "" && path != "null" {
		return message
	}
	if IsSetUp(home) {
		return message
	}
	saved := readPick(home)
	kept := []json.RawMessage{}
	for _, raw := range edits {
		var edit struct {
			KeyPath string  `json:"keyPath"`
			Value   *string `json:"value"`
		}
		if json.Unmarshal(raw, &edit) != nil || (edit.KeyPath != "model" && edit.KeyPath != "model_reasoning_effort") {
			kept = append(kept, raw)
			continue
		}
		value := ""
		if edit.Value != nil {
			value = *edit.Value
		}
		if edit.KeyPath == "model" {
			saved.Model = value
		} else {
			saved.Effort = value
		}
	}
	if len(kept) == len(edits) || writePick(home, saved) != nil {
		return message
	}
	params["edits"], _ = json.Marshal(kept)
	request["params"], _ = json.Marshal(params)
	rewritten, err := json.Marshal(request)
	if err != nil {
		return message
	}
	return rewritten
}
