package opencode

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Agent is OpenCode.
var Agent = agents.Agent{
	Name:             "opencode",
	Label:            "OpenCode",
	Help:             "Launch OpenCode through Dari; forward all following arguments (`dari setup opencode` for setup)",
	CodingAgent:      "opencode",
	Suggestion:       "default",
	Subscriptions:    []string{"openai_codex", "xai_grok", "opencode_go", "vercel_token_pass"},
	HandlesInterrupt: true,
	Configure: func(command *agents.Command, _, baseURL string, models agents.Models, _ bool) error {
		return Configure(command, baseURL, models)
	},
	SavedModel: func() string {
		dir, err := StateDir()
		if err != nil {
			return ""
		}
		return SavedModel(dir)
	},
	Setup: &agents.Setup{
		Applies: "new OpenCode sessions pick it up",
		IsSetUp: func(context.Context) (bool, bool) {
			dir, err := ConfigDir()
			return err == nil && IsSetUp(dir), false
		},
		Save: func(_ context.Context, key, baseURL string, models agents.Models) error {
			dir, err := ConfigDir()
			if err != nil {
				return err
			}
			return Setup(dir, baseURL, key, models)
		},
		Remove: func(context.Context) (bool, error) {
			dir, err := ConfigDir()
			if err != nil {
				return false, err
			}
			return RemoveSetup(dir)
		},
	},
	Traces: &agents.Traces{
		Path: func() (string, error) {
			data := os.Getenv("XDG_DATA_HOME")
			if data == "" {
				home, err := os.UserHomeDir()
				if err != nil {
					return "", fmt.Errorf("find home directory: %w", err)
				}
				data = filepath.Join(home, ".local", "share")
			}
			return filepath.Join(data, "opencode", "opencode.db"), nil
		},
		Sessions: openCodeSessions,
	},
	LeavePrivate: LeavePrivate,
}
