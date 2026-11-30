package antigravity

import (
	"context"
	"fmt"
	"os"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Agent is Antigravity CLI, with Dari as its model gateway. Its app takes the
// same gateway from the same environment. A Google AI plan cannot serve it:
// Antigravity sends a plan's requests only to Google.
var Agent = agents.Agent{
	Name:          "agy",
	Label:         "Antigravity CLI",
	Help:          "Launch Antigravity CLI through Dari; forward all following arguments (`dari setup agy` for setup)",
	CodingAgent:   Harness,
	Suggestion:    "default",
	Subscriptions: []string{"openai_codex", "xai_grok", "opencode_go", "vercel_token_pass"},
	// The launch's proxy must outlive a Ctrl-C that only interrupts a turn.
	HandlesInterrupt: true,
	Configure: func(command *agents.Command, key, baseURL string, models agents.Models, _ bool) error {
		return Configure(command, key, baseURL, models)
	},
	Prepare: func(_ context.Context, command *agents.Command, _ []string, key, _ string, _ agents.Models) error {
		return Prepare(command, key)
	},
	SavedModel: func() string {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		return SavedModel(home)
	},
	Setup: &agents.Setup{
		Applies:        "new terminals pick it up",
		Desktop:        "the Antigravity app",
		DesktopApplies: "restart the Antigravity app to apply it there",
		SharedConfig:   true,
		IsSetUp: func(context.Context) (bool, bool) {
			home, err := os.UserHomeDir()
			return err == nil && IsSetUp(home), false
		},
		Save: func(_ context.Context, key, baseURL string, _ agents.Models) error {
			home, err := os.UserHomeDir()
			if err != nil {
				return fmt.Errorf("find home directory: %w", err)
			}
			profiles, err := Profiles(home, os.Getenv("SHELL"), os.Getenv("ZDOTDIR"))
			if err != nil {
				return err
			}
			return Setup(home, profiles, baseURL, key)
		},
		Remove: func(context.Context) (bool, error) {
			home, err := os.UserHomeDir()
			if err != nil {
				return false, fmt.Errorf("find home directory: %w", err)
			}
			return RemoveSetup(home, os.Getenv("ZDOTDIR"))
		},
	},
	Local: local,
}

// local runs Antigravity CLI on the local model through the bridge, a
// gateway that also speaks the Gemini API.
func local(_ context.Context, command agents.Command, local agents.Local) (agents.Command, error) {
	url, key, err := local.Bridge()
	if err != nil {
		return command, err
	}
	models := agents.Models{Enabled: []string{"local/" + local.Model}}
	if err := Configure(&command, key, url, models); err != nil {
		return command, err
	}
	return command, Prepare(&command, key)
}
