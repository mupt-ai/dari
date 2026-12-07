package muse

import (
	"context"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Agent is Muse Code.
var Agent = agents.Agent{
	Name:          "muse",
	Label:         "Muse Code",
	Help:          "Launch Muse Code through Dari; forward all following arguments (`dari setup muse` for setup)",
	CodingAgent:   "muse_code",
	Suggestion:    "muse",
	Subscriptions: []string{"meta_muse", "xai_grok", "opencode_go", "vercel_token_pass"},
	RouterKey:     "dari-cli:muse-code",
	Configure: func(command *agents.Command, key, _ string, models agents.Models, _ bool) error {
		Configure(command, key, models)
		return nil
	},
	SavedModel: func() string {
		path, err := SettingsPath()
		if err != nil {
			return ""
		}
		return SavedModel(path)
	},
	Prepare: func(_ context.Context, command *agents.Command, args []string, key, baseURL string, _ agents.Models) error {
		return Prepare(command, args, key, baseURL)
	},
}
