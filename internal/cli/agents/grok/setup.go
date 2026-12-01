package grok

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	setupBegin    = "# >>> dari grok --setup >>>"
	setupEnd      = "# <<< dari grok --setup <<<"
	defaultKey    = "# dari grok --setup: saved default = "
	createdModels = "# dari grok --setup: created models table"
)

// IsSetUp reports whether configDir/config.toml contains Dari's setup.
func IsSetUp(configDir string) bool {
	config, err := readConfig(filepath.Join(configDir, "config.toml"))
	return err == nil && strings.Contains(config, setupBegin)
}

// savedModel reads the router model backing the Dari entry, so a config
// refresh keeps pointing that entry at the same model when still available.
func savedModel(configDir string) string {
	config, err := readConfig(filepath.Join(configDir, "config.toml"))
	if err != nil {
		return ""
	}
	inBlock, inModel := false, false
	for _, line := range strings.Split(config, "\n") {
		line = strings.TrimSpace(line)
		switch line {
		case setupBegin:
			inBlock, inModel = true, false
		case setupEnd:
			inBlock = false
		case "[model.dari]":
			inModel = true
		default:
			if key, value, ok := strings.Cut(line, "="); inBlock && inModel && ok && strings.TrimSpace(key) == "model" {
				model, _ := strconv.Unquote(strings.TrimSpace(value))
				return model
			}
		}
	}
	return ""
}

// Setup makes Dari the default Grok Build CLI model. The API key is stored
// with owner-only permissions.
func Setup(configDir, baseURL, key, model string) error {
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return fmt.Errorf("create Grok Build config directory: %w", err)
	}
	path := filepath.Join(configDir, "config.toml")
	existing, err := readConfig(path)
	if err != nil {
		return err
	}
	config, err := setupConfig(existing, baseURL, key, model)
	if err != nil {
		return err
	}
	return writeConfig(path, config)
}

// RemoveSetup restores the prior default model and removes Dari's model entry.
func RemoveSetup(configDir string) (bool, error) {
	path := filepath.Join(configDir, "config.toml")
	existing, err := readConfig(path)
	if err != nil {
		return false, err
	}
	config := removeSetup(existing)
	if config == existing {
		return false, nil
	}
	if strings.TrimSpace(config) == "" {
		if err := os.Remove(path); err != nil {
			return false, fmt.Errorf("remove Grok Build config: %w", err)
		}
		return true, nil
	}
	return true, writeConfig(path, config)
}

func setupConfig(existing, baseURL, key, model string) (string, error) {
	lines := strings.Split(removeSetup(existing), "\n")
	inModels := false
	modelsFound := false
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") {
			inModels = tableName(trimmed) == "models"
			modelsFound = modelsFound || inModels
			if tableName(trimmed) == "model.dari" {
				return "", errors.New("Grok Build config already defines model.dari; remove it, then run setup again")
			}
		}
		if inModels && isDefaultLine(trimmed) {
			lines[i] = defaultKey + line
		}
	}
	defaultLine := "default = \"dari\""
	if modelsFound {
		for i, line := range lines {
			if strings.HasPrefix(strings.TrimSpace(line), "[models]") {
				lines = slicesInsert(lines, i+1, setupBegin, defaultLine, setupEnd)
				break
			}
		}
	} else {
		lines = append(lines, "", createdModels, "[models]", setupBegin, defaultLine, setupEnd)
	}
	lines = append(lines, "", setupBegin, "[model.dari]",
		"name = \"Dari\"",
		"model = "+strconv.Quote(model),
		"base_url = "+strconv.Quote(strings.TrimRight(baseURL, "/")+"/v1"),
		"api_key = "+strconv.Quote(key),
		"api_backend = \"chat_completions\"",
		`extra_headers = { "x-dari-client-harness" = "grok_build" }`,
		setupEnd)
	return strings.TrimLeft(strings.TrimRight(strings.Join(lines, "\n"), "\n")+"\n", "\n"), nil
}

func slicesInsert(lines []string, at int, values ...string) []string {
	lines = append(lines, make([]string, len(values))...)
	copy(lines[at+len(values):], lines[at:len(lines)-len(values)])
	copy(lines[at:], values)
	return lines
}

func isDefaultLine(line string) bool {
	name, _, ok := strings.Cut(line, "=")
	return ok && strings.TrimSpace(name) == "default"
}

func tableName(header string) string {
	name := strings.TrimPrefix(header, "[")
	name, _, _ = strings.Cut(strings.TrimPrefix(name, "["), "]")
	return strings.NewReplacer("\"", "", "'", "").Replace(strings.TrimSpace(name))
}

func removeSetup(config string) string {
	var kept []string
	inBlock, changed := false, false
	for _, line := range strings.Split(config, "\n") {
		marker := strings.TrimSuffix(line, "\r")
		switch {
		case marker == setupBegin:
			inBlock, changed = true, true
		case inBlock && marker == setupEnd:
			inBlock = false
		case inBlock:
		case strings.HasPrefix(line, defaultKey):
			kept = append(kept, strings.TrimPrefix(line, defaultKey))
		default:
			kept = append(kept, line)
		}
	}
	if !changed || inBlock {
		return config
	}
	// Keep a generated table if the user added their own settings or comments.
	for i := 0; i+1 < len(kept); i++ {
		if strings.TrimSuffix(kept[i], "\r") != createdModels || strings.TrimSpace(kept[i+1]) != "[models]" {
			continue
		}
		j := i + 2
		for j < len(kept) && strings.TrimSpace(kept[j]) == "" {
			j++
		}
		end := i + 1
		if j == len(kept) || strings.HasPrefix(strings.TrimSpace(kept[j]), "[") {
			end++
		}
		kept = append(kept[:i], kept[end:]...)
		break
	}
	result := strings.Join(kept, "\n")
	return strings.TrimLeft(strings.TrimRight(result, "\n")+"\n", "\n")
}

func readConfig(path string) (string, error) {
	config, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("read Grok Build config: %w", err)
	}
	return string(config), nil
}

func writeConfig(path, config string) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".dari-grok-*.toml")
	if err != nil {
		return fmt.Errorf("write Grok Build config: %w", err)
	}
	defer os.Remove(file.Name())
	_, writeErr := file.WriteString(config)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return fmt.Errorf("write Grok Build config: %w", err)
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return fmt.Errorf("write Grok Build config: %w", err)
	}
	return nil
}
