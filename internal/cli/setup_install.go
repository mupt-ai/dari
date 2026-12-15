package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// Package versions match agent-e2e. For native installers, pin the vendor
// bootstrap script itself. Never pipe an unchecked HTTP response into bash.
type setupInstaller struct {
	args        []string
	url, digest string
}

var setupInstallers = map[string]setupInstaller{
	"claude":   {args: []string{"npm", "install", "-g", "@anthropic-ai/claude-code@2.1.332"}},
	"codex":    {args: []string{"npm", "install", "-g", "@openai/codex@0.172.0"}},
	"opencode": {args: []string{"npm", "install", "-g", "@opencode/cli@2.0.31"}},
	"pi":       {args: []string{"npm", "install", "-g", "@earendil-works/pi-coding-agent@1.6.0"}},
	"openclaw": {args: []string{"npm", "install", "-g", "openclaw@2026.9.6"}},
	"hermes":   {args: []string{"uv", "tool", "install", "--python", "3.11", "hermes-agent[mcp]==0.19.0"}},
	"muse":     {args: []string{"bash"}, url: "https://dev.meta.ai/install.sh", digest: "5196d820127a241211c96cf38f0b2e30cff8506a82e9da9508cd5f826632a0ca"},
	"agy":      {args: []string{"bash"}, url: "https://antigravity.google/cli/install.sh", digest: "62966c07365423bd4dc209355060744058fb30d60f5323e2d360e39de64e5042"},
	"grok":     {args: []string{"bash"}, url: "https://x.ai/cli/install.sh", digest: "1ae5b99d9e0dd6e32d8ace4fc44508346974c281ad1a53e946b36bccee268619"},
}

func (i setupInstaller) command(ctx context.Context, installer string) *exec.Cmd {
	// npm.cmd is a batch program, not an executable or a generated npm
	// package shim. Only fixed registry arguments go to cmd, never user input.
	if runtime.GOOS == "windows" && i.args[0] == "npm" && strings.HasSuffix(strings.ToLower(installer), ".cmd") {
		return exec.CommandContext(ctx, "cmd.exe", append([]string{"/d", "/c", "npm.cmd"}, i.args[1:]...)...)
	}
	return exec.CommandContext(ctx, installer, i.args[1:]...)
}

func (i setupInstaller) script(ctx context.Context) (io.Reader, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, i.url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download installer: %s", resp.Status)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != i.digest {
		return nil, fmt.Errorf("the installer at %s changed; nothing was run. Update Dari or install the agent manually", i.url)
	}
	return bytes.NewReader(data), nil
}

// Only explicit setup can offer an install, never a launch or a status check.
func ensureSetupAgent(ctx context.Context, in io.Reader, out io.Writer, name string) error {
	interactive := agentInputIsTerminal(in) && agentInputIsTerminal(out)
	// Preserve headless provisioning: only these two agents require their own
	// executable to read and write native configuration.
	if !interactive && name != "hermes" && name != "openclaw" {
		return nil
	}
	spec, ok := setupInstallers[name]
	if !ok {
		return fmt.Errorf("no installer for %s", name)
	}
	args := spec.args
	_, missing := agents.Executable(name)
	override := "DARI_" + strings.ToUpper(name) + "_PATH"
	if missing == nil || strings.TrimSpace(os.Getenv(override)) != "" {
		return missing
	}
	command := strings.Join(args, " ")
	if name == "hermes" {
		command = strings.Join(args[:len(args)-1], " ") + " '" + args[len(args)-1] + "'"
	}
	if !interactive {
		return fmt.Errorf("%w; run `%s` and retry setup", missing, command)
	}
	if spec.url != "" {
		if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
			return fmt.Errorf("%w; install %s manually and add it to PATH or set %s", missing, name, override)
		}
		command = "Run the vendor installer with Bash: " + spec.url + " (may edit shell profiles)."
	}
	installer, err := exec.LookPath(args[0])
	if err != nil {
		return fmt.Errorf("%w; install %s or add it to PATH, then retry setup", missing, args[0])
	}
	agent, _ := agentNamed(name)
	choice, err := runAgentRootChoiceTUI(in, out, "Install "+agent.Label+"?", []string{"Dari couldn't find " + name + " on PATH.", command}, []agentChoiceOption{{label: "Install & Continue"}, {label: "Cancel"}})
	if err != nil {
		return err
	}
	if choice != 0 {
		return errAgentChoiceCanceled
	}
	// Don't load project-specific package manager settings from the current repo.
	dir, err := os.MkdirTemp("", "dari-setup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	cmd := spec.command(ctx, installer)
	cmd.Dir = dir
	if spec.url != "" {
		cmd.Stdin, err = spec.script(ctx)
		if err != nil {
			return err
		}
	}
	startAgentSpinner(func(frame string) { fmt.Fprintf(out, "\r\033[K%s Installing %s…", frame, agent.Label) })
	log, err := cmd.CombinedOutput()
	stopAgentSpinner()
	fmt.Fprint(out, "\r\033[K")
	if err != nil {
		detail := strings.TrimSpace(string(log))
		return fmt.Errorf("install %s: %w\n%s", agent.Label, err, detail[max(0, len(detail)-800):])
	}
	if _, err := agents.Executable(name); err != nil {
		return fmt.Errorf("installer finished but %s is not on PATH; add its bin directory to PATH or set %s, then retry setup", name, override)
	}
	agentStep(out, "Installed "+agent.Label)
	return nil
}

func setupCanceled(err error) bool {
	return errors.Is(err, errAgentChoiceCanceled) || errors.Is(err, errAgentQuit)
}
