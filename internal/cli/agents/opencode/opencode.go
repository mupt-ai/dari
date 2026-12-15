// Package opencode launches OpenCode with session-local Dari configuration
// and a status plugin. The plugin's server and TUI halves are server.ts and
// tui.tsx, embedded as written.
package opencode

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

//go:embed server.ts
var serverPlugin string

//go:embed tui.tsx
var tuiPlugin string

// OpenCode subcommands that manage local state or the shared background
// service. That service can outlive this launch, so they get none of Dari's
// session-local configuration, temporary plugin, or routing key.
var openCodeManagementCommands = map[string]bool{
	"auth": true, "debug": true, "mcp": true, "plugin": true, "reload": true,
	"service": true, "session": true, "uninstall": true, "update": true, "upgrade": true,
}

// OpenCode subcommands that run their own in-process server, which already
// inherits Dari's environment. Every other invocation connects to the shared
// background service unless it is given --standalone.
var openCodeInProcessServers = map[string]bool{"acp": true, "serve": true}

// openCodeModelCommands accept --model. The interactive TUI does not; it uses
// the configured model instead, which outranks remembered selections.
var openCodeModelCommands = map[string]bool{"mini": true, "run": true}

// openCodeAgents are OpenCode's built-in subagents and small-model tasks.
// Pinning each keeps an agent model set in the user's own configuration from
// bypassing the router. Primary agents stay unpinned so /models can switch
// them; the configured model keeps them on Dari.
var openCodeAgents = []string{"general", "explore", "scout", "title", "summary", "compaction"}

// Configure points OpenCode at the router at baseURL through session-local
// configuration and adds the status plugin.
func Configure(command *agents.Command, baseURL string, models agents.Models) error {
	info := agents.OnlyRequestsInfo(command.Args)
	subcommand := openCodeSubcommand(command.Args)
	if !info && agents.ArgsContainFlag(command.Args, "--server") {
		return errors.New("dari opencode starts a private OpenCode server; remove --server")
	}
	// Pairing always targets the shared background service, which Dari cannot route.
	if !info && subcommand == "pair" {
		return errors.New("dari opencode cannot route paired clients; run `dari opencode serve` and connect to it instead")
	}
	if openCodeManagementCommands[subcommand] {
		command.Env = agents.WithoutEnvironment(command.Env, agents.RoutingAPIKeyEnv)
		return nil
	}
	status, err := agents.StatusEnvironment()
	if err != nil {
		return err
	}
	pluginDirectory, err := writeOpenCodeStatusPlugin()
	if err != nil {
		return err
	}
	config, err := openCodeConfig(baseURL, pluginDirectory, models)
	if err != nil {
		return err
	}
	status["OPENCODE_CONFIG_CONTENT"] = config
	command.Env = agents.WithEnvironment(command.Env, status)
	if info {
		return nil
	}
	if !openCodeInProcessServers[subcommand] && !agents.ArgsContainFlag(command.Args, "--standalone") {
		command.Args = agents.InsertBeforeDoubleDash(command.Args, []string{"--standalone"})
	}
	if openCodeModelCommands[subcommand] {
		// Keep a Dari model the user chose; anything else would bypass the router.
		if !offered(models, flagValue(command.Args, "--model")) {
			command.Args = replaceFlag(command.Args, "--model", []string{"--model", models.Default()})
		}
	}
	return nil
}

// openCodeValueFlags are OpenCode flags whose value is a separate argument, so
// it is not mistaken for the subcommand.
var openCodeValueFlags = map[string]bool{
	"--agent": true, "--completions": true, "--log-level": true, "--model": true, "-m": true,
	"--prompt": true, "--server": true, "--session": true, "-s": true,
}

// openCodeSubcommand returns the first positional argument, skipping leading
// flags such as `--print-logs` that OpenCode accepts before the subcommand.
func openCodeSubcommand(args []string) string {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			return ""
		}
		if !strings.HasPrefix(arg, "-") {
			return arg
		}
		if openCodeValueFlags[arg] {
			i++
		}
	}
	return ""
}

func replaceFlag(args []string, flag string, value []string) []string {
	result := make([]string, 0, len(args)+len(value))
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			result = append(result, args[i:]...)
			break
		}
		if arg == flag || flag == "--model" && arg == "-m" {
			i++
			continue
		}
		if strings.HasPrefix(arg, flag+"=") || flag == "--model" && strings.HasPrefix(arg, "-m=") {
			continue
		}
		result = append(result, arg)
	}
	return agents.InsertBeforeDoubleDash(result, value)
}

func flagValue(args []string, flag string) string {
	for i, arg := range args {
		if arg == "--" {
			break
		}
		if (arg == flag || flag == "--model" && arg == "-m") && i+1 < len(args) {
			return args[i+1]
		}
		if value, ok := strings.CutPrefix(arg, flag+"="); ok {
			return value
		}
	}
	return ""
}

func offered(models agents.Models, model string) bool {
	// A local model#variant still names the same offered model.
	if strings.HasPrefix(model, agents.ExplicitModelPrefix+"local/") {
		model, _, _ = strings.Cut(model, "#")
	}
	for _, candidate := range models.Menu() {
		if candidate == model {
			return true
		}
	}
	return false
}

func openCodeConfig(baseURL, pluginDirectory string, models agents.Models) (string, error) {
	body, err := json.Marshal(openCodeSettings(baseURL, pluginDirectory, "{env:"+agents.RoutingAPIKeyEnv+"}", models))
	if err != nil {
		return "", fmt.Errorf("encode OpenCode config: %w", err)
	}
	return string(body), nil
}

// openCodeSettings is Dari's OpenCode configuration: the router as the only
// provider, its models, and the status plugin. apiKey is the key itself, or
// a reference to the variable holding it.
func openCodeSettings(baseURL, pluginDirectory, apiKey string, models agents.Models) map[string]any {
	defaultModel := models.Default()
	pinned := make(map[string]any, len(openCodeAgents))
	for _, name := range openCodeAgents {
		pinned[name] = map[string]string{"model": defaultModel}
	}
	// Keys follow the provider name, so OpenCode's "dari/<key>" reference is
	// the same id the router accepts.
	offeredModels := map[string]any{}
	for index, model := range models.Menu() {
		name := strings.TrimPrefix(model, agents.ExplicitModelPrefix)
		if model == agents.RoutingModel {
			name = "Dari Router"
		}
		capabilities := map[string]any{"tools": true, "input": []string{"text", "image"}, "output": []string{"text"}}
		entry := map[string]any{
			"modelID":      model,
			"name":         name,
			"releaseDate":  menuReleaseDate(index),
			"capabilities": capabilities,
			"limit":        map[string]int{"context": models.ContextWindow(model), "output": 128_000},
		}
		if model == agents.RoutingModel {
			// The router chooses the thinking level: no variants to pick from.
			capabilities["reasoning"] = map[string]bool{"supported": false}
		} else {
			variants := []map[string]any{}
			efforts := []string{"low", "medium", "high"}
			if strings.HasPrefix(model, agents.ExplicitModelPrefix+"local/") {
				efforts = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}
			}
			for _, effort := range efforts {
				variants = append(variants, map[string]any{"id": effort, "settings": map[string]string{"reasoningEffort": effort}})
			}
			entry["variants"] = variants
		}
		offeredModels[strings.TrimPrefix(model, "dari/")] = entry
	}
	provider := map[string]any{
		"package": "@ai-sdk/openai-compatible",
		"name":    "Dari",
		"settings": map[string]string{
			"baseURL": baseURL + "/v1",
			"apiKey":  apiKey,
		},
		"models": offeredModels,
	}
	// A launch's key comes from its environment; saved settings carry the key.
	if strings.HasPrefix(apiKey, "{env:") {
		provider["env"] = []string{agents.RoutingAPIKeyEnv}
	}
	return map[string]any{
		"model":       defaultModel,
		"small_model": defaultModel,
		"agent":       pinned,
		"plugins":     []string{pluginDirectory},
		// /models lists only the router's models, not other configured providers.
		"enabled_providers": []string{"dari"},
		"providers":         map[string]any{"dari": provider},
	}
}

// menuReleaseDate is the release date OpenCode is told for the model at index
// in the menu. OpenCode's picker sorts a provider's models newest first, then
// by name, so dates one day apart keep the menu's order: routing first, then
// the router's. OpenCode 2's picker hides no model for its age (only
// deprecated ones), so a fixed date in the past lists every model; a date
// relative to now would drift in a config setup saved.
func menuReleaseDate(index int) string {
	return time.Date(2000, time.December, 31, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -index).Format(time.DateOnly)
}

// writeOpenCodeStatusPlugin writes the status plugin into Dari's cache and
// returns the plugin directory OpenCode loads it from.
func writeOpenCodeStatusPlugin() (string, error) {
	files := map[string]string{
		"server.ts": serverPlugin,
		"tui.tsx":   tuiPlugin,
	}
	var directory string
	for name, content := range files {
		path, err := agents.WriteCacheFile("opencode/plugin/"+name, content)
		if err != nil {
			return "", fmt.Errorf("write OpenCode plugin: %w", err)
		}
		directory = filepath.Dir(path)
	}
	return directory, nil
}

// LeavePrivate keeps the tool's MCP server in OpenCode's global config, the
// only place it reads servers from, and names the session to it in the
// launch's environment; outside a private session the server has no tool.
// OpenCode accepts an MCP elicitation without showing it, so the launch has
// its own permission prompt ask before each call instead.
func LeavePrivate(command *agents.Command, tool agents.PrivateTool) error {
	raw := agents.EnvironmentValue(command.Env, "OPENCODE_CONFIG_CONTENT")
	if raw == "" {
		return nil
	}
	server := agents.PrivateTool{Executable: tool.Executable}
	add := agents.AgentCommand(context.Background(), command.Path, append([]string{"mcp", "add", "--global", agents.PrivateToolServer, "--", tool.Executable}, server.MCPArgs(true)...)...)
	add.Env = command.Env
	if output, err := add.CombinedOutput(); err != nil {
		return fmt.Errorf("add Dari's leave_private_mode tool to OpenCode: %v: %s", err, strings.TrimSpace(string(output)))
	}
	var config map[string]any
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return fmt.Errorf("read OpenCode configuration: %w", err)
	}
	config["permission"] = map[string]any{agents.PrivateToolServer + "_leave_private_mode": "ask"}
	encoded, err := json.Marshal(config)
	if err != nil {
		return err
	}
	command.Env = agents.WithEnvironment(command.Env, map[string]string{
		"OPENCODE_CONFIG_CONTENT": string(encoded),
		agents.PrivateSessionEnv:  tool.Token,
	})
	return nil
}
