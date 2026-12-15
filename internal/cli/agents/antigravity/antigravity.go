// Package antigravity launches Antigravity CLI (`agy`) through Dari as its
// model gateway: it sends model calls in the Gemini API format to
// AGY_LLM_GATEWAY_URL with the key in AGY_LLM_GATEWAY_API_KEY, and lists in
// /model the models that URL serves and none of its own. A launch passes a
// status line with --settings, which Antigravity CLI uses for the session and
// never saves, so the user's own settings stay as they are.
package antigravity

import (
	"context"
	"encoding/json"
	"fmt"
	"os"

	"path/filepath"
	"regexp"
	"strings"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Harness names Antigravity CLI to Dari.
const Harness = "antigravity"

const (
	settingsFlag  = "--settings"
	gatewayURLEnv = "AGY_LLM_GATEWAY_URL"
)

// subcommands are Antigravity CLI's own, which take none of a session's
// flags (--model, --settings). They still reach the router: `agy models`
// lists its models and `agy acp` serves an editor's sessions on them.
var subcommands = map[string]bool{
	"acp": true, "agent": true, "agents": true, "changelog": true, "conversations": true, "help": true,
	"install": true, "mcp": true, "mic-serve": true, "models": true, "plugin": true, "plugins": true,
	"remote-control": true, "update": true,
}

func runsSession(args []string) bool {
	return len(args) == 0 || !subcommands[args[0]]
}

// Configure sends Antigravity CLI's model calls to the router at baseURL with
// the routing key. Antigravity CLI itself returns to the model and thinking
// level the user last picked; a launch names the default model only when the
// router no longer lists that pick or --local overrides it. The launcher
// puts the local model in Saved, but agy itself may remember a cloud model.
func Configure(command *agents.Command, key, baseURL string, models agents.Models) error {
	command.Env = agents.WithEnvironment(command.Env, map[string]string{
		gatewayURLEnv: baseURL,
		gatewayKeyEnv: key,
	})
	if runsSession(command.Args) && !agents.ArgsContainFlag(command.Args, "--model") &&
		(models.Default() != models.Saved || strings.HasPrefix(models.Default(), agents.ExplicitModelPrefix+"local/")) {
		command.Args = agents.InsertBeforeDoubleDash(command.Args, []string{"--model", models.Default()})
	}
	return nil
}

// Prepare runs Antigravity CLI through the launch's proxy, and draws Dari's
// routing status under its own status line unless the user draws their own.
func Prepare(command *agents.Command, key string) error {
	baseURL := agents.EnvironmentValue(command.Env, gatewayURLEnv)
	dir, err := os.MkdirTemp("", "dari-agy-status-")
	if err != nil {
		return err
	}
	proxyURL, stop, err := startProxy(key, baseURL, dir)
	if err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	previousCleanup := command.Cleanup
	command.Cleanup = func() {
		stop()
		_ = os.RemoveAll(dir)
		if previousCleanup != nil {
			previousCleanup()
		}
	}
	command.Env = agents.WithEnvironment(command.Env, map[string]string{gatewayURLEnv: proxyURL})
	if !runsSession(command.Args) {
		return nil
	}
	// Antigravity CLI keeps only the last --settings, so the user's own are
	// merged into the launch's.
	args, settings, err := takeSettings(command.Args)
	if err != nil {
		return err
	}
	if _, own := settings["statusLine"]; !own {
		executable, err := agents.StatusExecutable()
		if err != nil {
			return err
		}
		settings["statusLine"] = map[string]any{
			"type":               "command",
			"command":            agents.ShellQuote(executable) + " agent-status --antigravity " + agents.ShellQuote(dir),
			"stack_with_default": true,
		}
	}
	encoded, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	command.Args = agents.InsertBeforeDoubleDash(args, []string{settingsFlag, string(encoded)})
	return nil
}

// takeSettings removes the user's --settings from args and returns them: a
// JSON object, inline or as a file path.
func takeSettings(args []string) ([]string, map[string]any, error) {
	settings := map[string]any{}
	rest := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			rest = append(rest, args[i:]...)
			break
		}
		value, inline := strings.CutPrefix(arg, settingsFlag+"=")
		if !inline {
			if arg != settingsFlag {
				rest = append(rest, arg)
				continue
			}
			if i+1 >= len(args) {
				return nil, nil, fmt.Errorf("%s needs a JSON object or a file path", settingsFlag)
			}
			i++
			value = args[i]
		}
		raw := []byte(value)
		if !strings.HasPrefix(strings.TrimSpace(value), "{") {
			read, err := os.ReadFile(value)
			if err != nil {
				return nil, nil, fmt.Errorf("read %s: %w", settingsFlag, err)
			}
			raw = read
		}
		if err := json.Unmarshal(raw, &settings); err != nil {
			return nil, nil, fmt.Errorf("%s is not a JSON object: %w", settingsFlag, err)
		}
	}
	return rest, settings, nil
}

// levelLabel is the thinking level the router's model list puts after a
// model's name, as in "anthropic/claude-opus-5-5 (High)".
var levelLabel = regexp.MustCompile(` \([A-Za-z]+\)$`)

// SavedModel is the model the user last picked in /model. Antigravity CLI
// saves the name its menu shows, which for one of the router's models is the
// model's ID and thinking level. Any other pick, Dari Routing among them,
// names none of the router's models.
func SavedModel(home string) string {
	raw, err := os.ReadFile(filepath.Join(home, ".gemini", "antigravity-cli", "settings.json"))
	if err != nil {
		return ""
	}
	var settings struct {
		Model string `json:"model"`
	}
	if json.Unmarshal(raw, &settings) != nil || settings.Model == "" {
		return ""
	}
	return agents.ExplicitModelPrefix + levelLabel.ReplaceAllString(settings.Model, "")
}

// LeavePrivate keeps the tool's MCP server in Antigravity CLI's own MCP
// config, the only place it reads servers from, and names the session to it
// in the launch's environment; outside a private session the server has no
// tool. Antigravity CLI cancels an MCP elicitation without showing it, so its
// own tool permission prompt asks instead.
func LeavePrivate(command *agents.Command, tool agents.PrivateTool) error {
	server := agents.PrivateTool{Executable: tool.Executable}
	add := agents.AgentCommand(context.Background(), command.Path, append([]string{"mcp", "add", agents.PrivateToolServer, "--", tool.Executable}, server.MCPArgs(true)...)...)
	add.Env = command.Env
	if output, err := add.CombinedOutput(); err != nil {
		return fmt.Errorf("add Dari's leave_private_mode tool to Antigravity CLI: %v: %s", err, strings.TrimSpace(string(output)))
	}
	command.Env = agents.WithEnvironment(command.Env, map[string]string{agents.PrivateSessionEnv: tool.Token})
	return nil
}
