package claude

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// cliSetupFile, beside Claude Code's settings, records what setup replaced
// there so RemoveCLISetup restores it, and marks Claude Code as set up.
const cliSetupFile = "dari-setup.json"

// The top-level settings setup writes, besides `env`.
const (
	modelKey       = "model"
	modelPickerKey = "modelPicker"
	statusLineKey  = "statusLine"
)

// gatewayHookSuffix ends the command of the session-start hook setup adds,
// which is how setup and removal find it among the user's own hooks.
const gatewayHookSuffix = " agent-hook --claude"

// SavedModel is the user's last Dari pick in Claude Code's /model, or "".
// /model saves a pick as Claude Code's default model, which stays there only
// where `claude` itself routes through Dari (CLISetup); see agents.KeepPick.
func SavedModel(settingsPath string) string {
	if IsCLISetUp(settingsPath) {
		settings, _ := readJSON(settingsPath)
		model, _ := settings[modelKey].(string)
		return model
	}
	return agents.KeepPick(settingsPath, []string{modelKey}, func(settings map[string]any) string {
		if model, _ := settings[modelKey].(string); strings.HasPrefix(model, "dari/") {
			return model
		}
		return ""
	})
}

// ForgetPick drops the Dari pick, for a /model switch back to Default in a
// `dari claude` session.
func ForgetPick(settingsPath string) {
	if !IsCLISetUp(settingsPath) {
		agents.ForgetPick(settingsPath, []string{modelKey})
	}
}

// CLISetup writes Dari into Claude Code's user settings so `claude` itself
// routes through Dari as `dari claude` does: the router and key, the model to
// start on (the launch's default, which keeps the user's last /model pick),
// the router's models in /model, and Dari's status line unless the user has
// their own. Setup reruns it, as does a routing mode switch, so the settings
// follow the routing mode and the claude.ai login of the Claude Code at
// executable. Each value it replaces is recorded the first time.
func CLISetup(settingsPath, executable, baseURL, key string, models agents.Models) error {
	settings, err := readJSON(settingsPath)
	if err != nil {
		return err
	}
	setupPath := filepath.Join(filepath.Dir(settingsPath), cliSetupFile)
	setup, err := readJSON(setupPath)
	if err != nil {
		return err
	}
	replaced := recorded(setup, "settings")
	replacedEnv := recorded(setup, "env")

	set := func(key string, value any) {
		if _, ok := replaced[key]; !ok {
			replaced[key] = previous(settings, key)
		}
		settings[key] = value
	}
	set(modelKey, StartModel(models))
	set(modelPickerKey, map[string]any{"options": pickerOptions(models), "replaceBuiltInOptions": true})
	// A status line the user set before Dari is theirs to keep.
	if _, owned := replaced[statusLineKey]; owned || settings[statusLineKey] == nil {
		statusLine, err := statusLineSettings()
		if err != nil {
			return err
		}
		set(statusLineKey, statusLine)
	}

	env, _ := settings["env"].(map[string]any)
	if env == nil {
		env = map[string]any{}
	}
	headers, _ := env[customHeadersEnv].(string)
	routing := routingEnvironment(key, baseURL, headers, SignedInToClaudeAI(executable), models)
	for name, value := range routing {
		if _, ok := replacedEnv[name]; !ok {
			replacedEnv[name] = previous(env, name)
		}
		env[name] = value
	}
	// Dari owns the subagent model: without routing, an earlier launch's pin
	// goes, so subagents follow the session's model. Removal restores the
	// user's own from before setup.
	if _, ok := routing[subagentModelEnv]; !ok {
		if _, ok := replacedEnv[subagentModelEnv]; !ok {
			replacedEnv[subagentModelEnv] = previous(env, subagentModelEnv)
		}
		delete(env, subagentModelEnv)
	}
	settings["env"] = env
	if err := setGatewayHook(settings); err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o700); err != nil {
		return fmt.Errorf("create Claude Code settings directory: %w", err)
	}
	// The record first: settings written without it could not be undone.
	if err := writeJSON(setupPath, map[string]any{"settings": replaced, "env": replacedEnv}); err != nil {
		return err
	}
	return writeJSON(settingsPath, settings)
}

// RemoveCLISetup restores what CLISetup replaced in Claude Code's settings and
// reports whether Claude Code was set up.
func RemoveCLISetup(settingsPath string) (bool, error) {
	setupPath := filepath.Join(filepath.Dir(settingsPath), cliSetupFile)
	setup, err := readJSON(setupPath)
	if err != nil {
		return false, err
	}
	if len(setup) == 0 {
		return false, nil
	}
	settings, err := readJSON(settingsPath)
	if err != nil {
		return false, err
	}
	restore(settings, recorded(setup, "settings"))
	// A Dari model saved before setup (by /model in a `dari claude` session)
	// would send plain `claude` to a model Anthropic does not have.
	if model, _ := settings[modelKey].(string); strings.HasPrefix(model, "dari/") {
		delete(settings, modelKey)
	}
	env, _ := settings["env"].(map[string]any)
	if env == nil {
		env = map[string]any{}
	}
	restore(env, recorded(setup, "env"))
	if len(env) == 0 {
		delete(settings, "env")
	} else {
		settings["env"] = env
	}
	removeGatewayHook(settings)
	if err := writeJSON(settingsPath, settings); err != nil {
		return false, err
	}
	if err := os.Remove(setupPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("remove %s: %w", setupPath, err)
	}
	return true, nil
}

// previous records a value setup replaces: {"value": v}, or {} when absent.
func previous(values map[string]any, key string) map[string]any {
	if value, ok := values[key]; ok {
		return map[string]any{"value": value}
	}
	return map[string]any{}
}

// recorded is one section of the setup record, created when missing.
func recorded(setup map[string]any, section string) map[string]any {
	values, _ := setup[section].(map[string]any)
	if values == nil {
		values = map[string]any{}
	}
	return values
}

func restore(values map[string]any, replaced map[string]any) {
	for key, record := range replaced {
		fields, _ := record.(map[string]any)
		if value, ok := fields["value"]; ok {
			values[key] = value
		} else {
			delete(values, key)
		}
	}
}

// IsCLISetUp reports whether Dari is set up in Claude Code's settings.
func IsCLISetUp(settingsPath string) bool {
	_, err := os.Stat(filepath.Join(filepath.Dir(settingsPath), cliSetupFile))
	return err == nil
}

// setGatewayHook adds a session-start hook that starts this computer's
// gateway, which plain `claude` routes through and no launcher has started.
// The user's own hooks are kept, so it is one entry among them, not a
// recorded value.
func setGatewayHook(settings map[string]any) error {
	executable, err := agents.StatusExecutable()
	if err != nil {
		return err
	}
	removeGatewayHook(settings)
	hooks, _ := settings["hooks"].(map[string]any)
	if hooks == nil {
		hooks = map[string]any{}
	}
	entries, _ := hooks["SessionStart"].([]any)
	hooks["SessionStart"] = append(entries, map[string]any{"hooks": []any{map[string]any{
		"type":    "command",
		"command": agents.ShellQuote(executable) + gatewayHookSuffix,
		"timeout": 30,
	}}})
	settings["hooks"] = hooks
	return nil
}

func removeGatewayHook(settings map[string]any) {
	hooks, _ := settings["hooks"].(map[string]any)
	entries, _ := hooks["SessionStart"].([]any)
	kept := []any{}
	for _, entry := range entries {
		fields, _ := entry.(map[string]any)
		commands, _ := fields["hooks"].([]any)
		own := len(commands) == 1
		for _, command := range commands {
			text, _ := command.(map[string]any)["command"].(string)
			own = own && strings.HasSuffix(text, gatewayHookSuffix)
		}
		if !own {
			kept = append(kept, entry)
		}
	}
	if len(kept) == len(entries) {
		return
	}
	if len(kept) > 0 {
		hooks["SessionStart"] = kept
		return
	}
	delete(hooks, "SessionStart")
	if len(hooks) == 0 {
		delete(settings, "hooks")
	}
}
