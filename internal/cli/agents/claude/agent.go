package claude

import (
	"context"
	"path/filepath"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Agent is Claude Code, and the Claude app set up apart from it.
var Agent = agents.Agent{
	Name:          "claude",
	Label:         "Claude Code",
	Help:          "Launch Claude Code through Dari; forward all following arguments (`dari setup claude` for setup)",
	CodingAgent:   "claude_code",
	Suggestion:    "claude",
	Subscriptions: []string{"anthropic_claude_code", "openai_codex", "xai_grok", "opencode_go", "vercel_token_pass"},
	RouterKey:     "dari-cli:claude-code",
	SessionEnv:    "CLAUDE_CODE_SESSION_ID",
	// A launch whose settings are in a temporary file waits for Claude Code
	// to exit, to remove it.
	HandlesInterrupt: true,
	Configure:        Configure,
	// Claude Code keeps the user's pick even while the router cannot serve it.
	StartModel: StartModel,
	Warnings:   Warnings,
	SavedModel: func() string {
		settings, err := SettingsPath()
		if err != nil {
			return ""
		}
		return SavedModel(settings)
	},
	Setup: &agents.Setup{
		Applies:        "new Claude Code sessions pick it up",
		Desktop:        "the Claude app",
		DesktopApplies: "restart the Claude app to apply it there",
		IsSetUp: func(context.Context) (bool, bool) {
			return CLISetUp(), AppSetUp()
		},
		Save: func(_ context.Context, key, baseURL string, models agents.Models) error {
			settings, err := SettingsPath()
			if err != nil {
				return err
			}
			// Without Claude Code on PATH there is no login to keep.
			executable, _ := agents.Executable("claude")
			return CLISetup(settings, executable, baseURL, key, models)
		},
		SaveDesktop: func(key, baseURL string, models agents.Models) error {
			dir, err := DesktopDir()
			if err != nil {
				return err
			}
			settings, err := SettingsPath()
			if err != nil {
				return err
			}
			return Setup(dir, settings, baseURL, key, models)
		},
		Remove: func(context.Context) (bool, error) {
			dir, err := DesktopDir()
			if err != nil {
				return false, err
			}
			settings, err := SettingsPath()
			if err != nil {
				return false, err
			}
			// Claude Code first, then the app: the app's setup also sets the
			// hint-header variable, which Claude Code's setup may have recorded as
			// already set, and the app's removal clears it.
			cli, err := RemoveCLISetup(settings)
			if err != nil {
				return false, err
			}
			app, err := RemoveSetup(dir, settings)
			return app || cli, err
		},
	},
	Traces: &agents.Traces{
		Path: func() (string, error) {
			settings, err := SettingsPath()
			return filepath.Join(filepath.Dir(settings), "projects"), err
		},
		Sessions: agents.TranscriptFiles(parseClaudeTranscript, "*.jsonl"),
	},
	LeavePrivate: LeavePrivate,
}

// CLISetUp reports whether Claude Code has Dari set up.
func CLISetUp() bool {
	settings, err := SettingsPath()
	return err == nil && IsCLISetUp(settings)
}

// AppSetUp reports whether the Claude app has Dari set up.
func AppSetUp() bool {
	dir, err := DesktopDir()
	return err == nil && IsSetUp(dir)
}
