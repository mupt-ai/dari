// Package pi launches Pi with a Dari provider extension that shows routing
// status in Pi's footer. The extension is extension.ts, embedded as written.
package pi

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

//go:embed extension.ts
var extension string

// Configure points the Dari provider extension (installed by Setup) at the
// router at baseURL for this launch, offers the launch's models in Pi's model
// picker, and starts on the default model unless the user passed their own
// --model.
func Configure(command *agents.Command, baseURL string, models agents.Models) error {
	status, err := agents.StatusEnvironment()
	if err != nil {
		return err
	}
	menu, err := json.Marshal(models.Menu())
	if err != nil {
		return fmt.Errorf("encode Pi models: %w", err)
	}
	status["DARI_MODELS"] = string(menu)
	windows, err := json.Marshal(contextWindows(models))
	if err != nil {
		return fmt.Errorf("encode Pi context windows: %w", err)
	}
	status["DARI_CONTEXT_WINDOWS"] = string(windows)
	command.Env = agents.WithEnvironment(command.Env, status)
	args := []string{"--provider", "dari"}
	// Pi loads the provider extension Setup installed on its own. A launch
	// without it (not set up, or an older copy) brings its own.
	if !installed() {
		extensionPath, err := agents.WriteCacheFile("pi/provider.ts", extension)
		if err != nil {
			return fmt.Errorf("write Pi provider: %w", err)
		}
		args = append([]string{"--extension", extensionPath}, args...)
	}
	// A --model the user passed is theirs; Pi takes the last one.
	if !agents.ArgsContainFlag(command.Args, "--model") {
		args = append(args, "--model", models.Default())
	}
	// Scoping the router's models makes /model open on them rather than on
	// every provider the user has signed in to.
	if !agents.ArgsContainFlag(command.Args, "--models") {
		scoped := make([]string, 0, len(models.Menu()))
		for _, model := range models.Menu() {
			scoped = append(scoped, "dari/"+model)
		}
		args = append(args, "--models", strings.Join(scoped, ","))
	}
	command.Args = agents.InsertBeforeDoubleDash(command.Args, args)
	return nil
}

// contextWindows is the window Pi compacts against on each menu model.
func contextWindows(models agents.Models) map[string]int {
	windows := map[string]int{}
	for _, model := range models.Menu() {
		windows[model] = models.ContextWindow(model)
	}
	return windows
}

// installed reports whether Pi's extensions directory has this provider
// extension, as Setup installs it.
func installed() bool {
	dir, err := AgentDir()
	if err != nil {
		return false
	}
	content, err := os.ReadFile(filepath.Join(dir, "extensions", extensionFile))
	return err == nil && string(content) == extension
}

// LeavePrivate names the session to the provider extension, which gives Pi
// the tool and asks the user in Pi's own dialog.
func LeavePrivate(command *agents.Command, tool agents.PrivateTool) error {
	command.Env = agents.WithEnvironment(command.Env, map[string]string{agents.PrivateSessionEnv: tool.Token})
	return nil
}
