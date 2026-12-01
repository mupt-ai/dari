package grok

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Agent is the Grok Build CLI. Launches use the router saved by setup.
var Agent = agents.Agent{
	Name:          "grok",
	Label:         "Grok Build",
	Help:          "Launch Grok Build on its saved router after setup (`dari setup grok` for setup)",
	CodingAgent:   "grok_build",
	Suggestion:    "default",
	Subscriptions: []string{"xai_grok", "openai_codex", "opencode_go", "vercel_token_pass"},
	SavedModel: func() string {
		dir, err := home()
		if err != nil {
			return ""
		}
		return savedModel(dir)
	},
	Setup: &agents.Setup{
		Applies: "new Grok Build CLI sessions pick it up",
		IsSetUp: func(context.Context) (bool, bool) {
			dir, err := home()
			if err != nil {
				return false, false
			}
			return IsSetUp(dir), false
		},
		Save: func(_ context.Context, key, baseURL string, models agents.Models) error {
			dir, err := home()
			if err != nil {
				return err
			}
			return Setup(dir, baseURL, key, models.Default())
		},
		Remove: func(context.Context) (bool, error) {
			dir, err := home()
			if err != nil {
				return false, err
			}
			return RemoveSetup(dir)
		},
	},
}

func home() (string, error) {
	if dir := strings.TrimSpace(os.Getenv("GROK_HOME")); dir != "" {
		return dir, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("find home directory: %w", err)
	}
	return filepath.Join(home, ".grok"), nil
}
