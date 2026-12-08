package opencode

import (
	"encoding/json"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// OpenCode compacts against each model's own limit, so a model the router
// serves a smaller window for must say so; one the router states no window
// for keeps the 1M default.
func TestModelsListTheRoutersContextWindows(t *testing.T) {
	raw, err := openCodeConfig("http://localhost", "plugin", agents.Models{
		Routing:        true,
		Enabled:        []string{"openai/gpt-6.2-sol"},
		ContextWindows: map[string]int{"dari/model/openai/gpt-6.2-sol": 272_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Providers map[string]struct {
			Models map[string]struct {
				Limit map[string]int `json:"limit"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatal(err)
	}
	models := config.Providers["dari"].Models
	if got := models["model/openai/gpt-6.2-sol"].Limit["context"]; got != 272_000 {
		t.Errorf("gpt-6.2-sol context = %d, want the router's 272000", got)
	}
	if got := models["routing"].Limit["context"]; got != 1_000_000 {
		t.Errorf("routing context = %d, want the 1000000 default", got)
	}
}

func TestDirectModelsOfferThinkingVariants(t *testing.T) {
	raw, err := openCodeConfig("http://localhost", "plugin", agents.Models{Routing: true, Enabled: []string{"openai/gpt-5.5"}})
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Providers map[string]struct {
			Models map[string]struct {
				Capabilities struct {
					Reasoning *struct {
						Supported bool `json:"supported"`
					} `json:"reasoning"`
				} `json:"capabilities"`
				Variants []struct {
					ID       string            `json:"id"`
					Settings map[string]string `json:"settings"`
				} `json:"variants"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatal(err)
	}
	models := config.Providers["dari"].Models
	// OpenCode would otherwise offer its own default variants.
	routing := models["routing"]
	if len(routing.Variants) != 0 || routing.Capabilities.Reasoning == nil || routing.Capabilities.Reasoning.Supported {
		t.Fatal("router must choose its own thinking level")
	}
	variants := models["model/openai/gpt-5.5"].Variants
	if len(variants) != 3 {
		t.Fatalf("variants = %+v", variants)
	}
	for i, effort := range []string{"low", "medium", "high"} {
		if variants[i].ID != effort || variants[i].Settings["reasoningEffort"] != effort {
			t.Fatalf("variant %d = %+v, want %s", i, variants[i], effort)
		}
	}
}

// OpenCode's picker lists a provider's models newest first, then by name; the
// dates it is given keep the menu's order.
func TestModelsKeepTheMenuOrderInOpenCodesPicker(t *testing.T) {
	models := agents.Models{Routing: true, Enabled: []string{"openai/gpt-6.1-sol", "anthropic/claude-opus-5-5", "anthropic/claude-fable-5-2"}}
	raw, err := openCodeConfig("http://localhost", "plugin", models)
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Providers map[string]struct {
			Models map[string]struct {
				ModelID     string `json:"modelID"`
				Name        string `json:"name"`
				ReleaseDate string `json:"releaseDate"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatal(err)
	}
	type row struct{ id, name, released string }
	var rows []row
	for _, model := range config.Providers["dari"].Models {
		rows = append(rows, row{model.ModelID, model.Name, model.ReleaseDate})
	}
	// OpenCode's own order: newest first, then name.
	slices.SortFunc(rows, func(a, b row) int {
		if c := strings.Compare(b.released, a.released); c != 0 {
			return c
		}
		return strings.Compare(a.name, b.name)
	})
	var picker []string
	for _, r := range rows {
		picker = append(picker, r.id)
	}
	if !slices.Equal(picker, models.Menu()) {
		t.Fatalf("picker = %q, want the menu %q", picker, models.Menu())
	}
}

func TestBuildOpenCodeCommandInjectsSessionConfig(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	// os.UserCacheDir prefers XDG_CACHE_HOME on Linux.
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	command := launch()
	if err := Configure(&command, "https://routing.dari.dev/router_1", agents.Models{Routing: true}); err != nil {
		t.Fatal(err)
	}
	// The plugin sits at a stable cache path, so the launch needs no cleanup and
	// can hand its process to OpenCode.
	if command.Cleanup != nil {
		t.Fatal("OpenCode command should not need cleanup: its plugin is cached")
	}
	if !slices.Equal(command.Args, []string{"--standalone"}) {
		t.Fatalf("args = %q", command.Args)
	}
	raw := agents.EnvironmentValue(command.Env, "OPENCODE_CONFIG_CONTENT")
	if strings.Contains(raw, "dari_route") {
		t.Fatal("config contains the secret key")
	}
	var config struct {
		Model            string                       `json:"model"`
		SmallModel       string                       `json:"small_model"`
		EnabledProviders []string                     `json:"enabled_providers"`
		Agent            map[string]map[string]string `json:"agent"`
		Plugins          []string                     `json:"plugins"`
		Providers        map[string]struct {
			Settings map[string]string `json:"settings"`
			Models   map[string]struct {
				ModelID      string `json:"modelID"`
				Capabilities struct {
					Input []string `json:"input"`
				} `json:"capabilities"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(config.EnabledProviders, []string{"dari"}) {
		t.Errorf("enabled_providers = %q, want only dari in /models", config.EnabledProviders)
	}
	if config.Model != agents.RoutingModel || config.SmallModel != agents.RoutingModel {
		t.Errorf("model = %q, small_model = %q", config.Model, config.SmallModel)
	}
	for _, name := range []string{"general", "explore", "scout", "title", "summary", "compaction"} {
		if config.Agent[name]["model"] != agents.RoutingModel {
			t.Errorf("agent %s model = %q", name, config.Agent[name]["model"])
		}
	}
	// Primary agents follow /models.
	for _, name := range []string{"build", "plan"} {
		if _, pinned := config.Agent[name]; pinned {
			t.Errorf("agent %s is pinned", name)
		}
	}
	dari := config.Providers["dari"]
	if dari.Settings["baseURL"] != "https://routing.dari.dev/router_1/v1" {
		t.Errorf("baseURL = %q", dari.Settings["baseURL"])
	}
	if dari.Settings["apiKey"] != "{env:DARI_ROUTING_API_KEY}" {
		t.Errorf("apiKey = %q", dari.Settings["apiKey"])
	}
	model := dari.Models["routing"]
	if model.ModelID != agents.RoutingModel {
		t.Errorf("model id = %q", model.ModelID)
	}
	if !slices.Contains(model.Capabilities.Input, "image") {
		t.Errorf("model does not accept images: %+v", model)
	}

	if len(config.Plugins) != 1 {
		t.Fatalf("plugins = %q", config.Plugins)
	}
	plugin := config.Plugins[0]
	server, err := os.ReadFile(filepath.Join(plugin, "server.ts"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`ctx.session.hook("model.request"`, `"x-opencode-request-kind"`, `"x-opencode-agent"`, `ctx.session.hook("http.response"`, `"x-dari-selected-model"`, `"agent-status", "--headers"`, `providerID: "dari"`,
		`, ...args], { stdout: "pipe"`,
		`process.env.DARI_STATUS_EXECUTABLE`,
		`generations[sessionID] !== generation`,
	} {
		if !strings.Contains(string(server), want) {
			t.Errorf("server plugin does not record routing status (%s missing)", want)
		}
	}
	if string(server) != serverPlugin {
		t.Error("server plugin differs from agents/opencode/server.ts")
	}
	if agents.EnvironmentValue(command.Env, "DARI_STATUS_EXECUTABLE") == "" {
		t.Errorf("status environment = %q", agents.EnvironmentValue(command.Env, "DARI_STATUS_EXECUTABLE"))
	}
	tui, err := os.ReadFile(filepath.Join(plugin, "tui.tsx"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(tui), `append: "prompt.footer.status"`) {
		t.Errorf("TUI plugin does not show routing status: %s", tui)
	}

}

func TestBuildOpenCodeCommandArguments(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	// os.UserCacheDir prefers XDG_CACHE_HOME on Linux.
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	tests := []struct {
		name string
		args []string
		want []string
	}{
		{"directory", []string{"./repo"}, []string{"./repo", "--standalone"}},
		{"run replaces user model", []string{"run", "-m", "openai/gpt", "fix it"}, []string{"run", "fix it", "--standalone", "--model", agents.RoutingModel}},
		{"run keeps prompt after double dash", []string{"run", "--", "--help"}, []string{"run", "--standalone", "--model", agents.RoutingModel, "--", "--help"}},
		{"mini replaces user model", []string{"mini", "--model=openai/gpt"}, []string{"mini", "--standalone", "--model", agents.RoutingModel}},
		{"explicit standalone", []string{"--standalone", "--auto"}, []string{"--standalone", "--auto"}},
		{"mini", []string{"mini"}, []string{"mini", "--standalone", "--model", agents.RoutingModel}},
		{"models command does not get model flag", []string{"models"}, []string{"models", "--standalone"}},
		{"stats command does not get model flag", []string{"stats"}, []string{"stats", "--standalone"}},
		{"api uses private server without model flag", []string{"api", "GET", "/session"}, []string{"api", "GET", "/session", "--standalone"}},
		{"leading flag before models", []string{"--print-logs", "models"}, []string{"--print-logs", "models", "--standalone"}},
		{"leading valued flag before serve", []string{"--log-level", "debug", "serve"}, []string{"--log-level", "debug", "serve"}},
		{"leading valued flag before run", []string{"--log-level", "debug", "run", "hi"}, []string{"--log-level", "debug", "run", "hi", "--standalone", "--model", agents.RoutingModel}},
		{"interactive session value is not a subcommand", []string{"-s", "ses_1"}, []string{"-s", "ses_1", "--standalone"}},
		{"serve inherits environment", []string{"serve"}, []string{"serve"}},
		{"help", []string{"--help"}, []string{"--help"}},
		{"version", []string{"run", "-v"}, []string{"run", "-v"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			command := launch(tt.args...)
			if err := Configure(&command, "https://routing.dari.dev", agents.Models{Routing: true}); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(command.Args, tt.want) {
				t.Fatalf("args = %q, want %q", command.Args, tt.want)
			}
			if agents.EnvironmentValue(command.Env, "OPENCODE_CONFIG_CONTENT") == "" {
				t.Fatal("OpenCode config was not injected")
			}
		})
	}
}

func TestBuildOpenCodeManagementCommandsGetNoDariConfig(t *testing.T) {
	for _, args := range [][]string{{"service", "start"}, {"session", "list"}, {"--print-logs", "service", "restart"}} {
		command := launch(args...)
		if err := Configure(&command, "https://routing.dari.dev", agents.Models{Routing: true}); err != nil {
			t.Fatal(err)
		}
		if command.Cleanup != nil {
			t.Errorf("%q needs cleanup for a plugin it did not write", args)
		}
		if !slices.Equal(command.Args, args) {
			t.Errorf("args = %q, want %q", command.Args, args)
		}
		for _, name := range []string{"OPENCODE_CONFIG_CONTENT", agents.RoutingAPIKeyEnv} {
			if agents.EnvironmentValue(command.Env, name) != "" {
				t.Errorf("%q passes %s to the shared service", args, name)
			}
		}
	}
}

func TestBuildOpenCodeCommandRejectsPairing(t *testing.T) {
	command := launch("--print-logs", "pair")
	err := Configure(&command, "https://routing.dari.dev", agents.Models{Routing: true})
	if err == nil || !strings.Contains(err.Error(), "dari opencode serve") {
		t.Fatalf("error = %v", err)
	}
}

func TestBuildOpenCodeCommandRejectsSharedServer(t *testing.T) {
	command := launch("--server", "http://127.0.0.1:4096")
	err := Configure(&command, "https://routing.dari.dev", agents.Models{Routing: true})
	if err == nil || !strings.Contains(err.Error(), "remove --server") {
		t.Fatalf("error = %v", err)
	}
}

// statusPluginCommand runs a bun harness in dir with the environment an agent
// launch sets, using renderScript as the status renderer.
func statusPluginCommand(t *testing.T, bun, dir, renderScript string) *exec.Cmd {
	t.Helper()
	script := filepath.Join(dir, "render.ts")
	renderer := filepath.Join(dir, "render.sh")
	if err := os.WriteFile(script, []byte(renderScript), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapper := "#!/bin/sh\nexec " + agents.ShellQuote(bun) + " " + agents.ShellQuote(script) + " \"$@\"\n"
	if err := os.WriteFile(renderer, []byte(wrapper), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bun, "run.ts")
	cmd.Dir = dir
	cmd.Env = agents.WithEnvironment(os.Environ(), map[string]string{"DARI_STATUS_EXECUTABLE": renderer})
	return cmd
}

// launch builds the command the launcher passes to Configure: OpenCode's
// arguments with the routing key in the environment.
func launch(args ...string) agents.Command {
	return agents.Command{Path: "/opencode", Args: args, Env: []string{agents.RoutingAPIKeyEnv + "=dari_route"}}
}
