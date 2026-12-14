package agents

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// npm's Windows launchers end in a quoted %dp0% path followed by %*.
// Run that entry point directly: CreateProcess can't execute batch files,
// and passing prompts or config JSON through cmd.exe would interpret them.
var npmEntry = regexp.MustCompile(`(?im)"%dp0%[\\/]([^"%\r\n]+)"[ \t]+%\*[ \t]*\r?$`)

func AgentCommand(ctx context.Context, path string, args ...string) *exec.Cmd {
	if runtime.GOOS == "windows" && strings.EqualFold(filepath.Ext(path), ".cmd") {
		data, err := os.ReadFile(path)
		if entry := npmEntry.FindSubmatch(data); err == nil && entry != nil {
			dir := filepath.Dir(path)
			script := filepath.Join(dir, string(entry[1]))
			node := filepath.Join(dir, "node.exe")
			if _, err := os.Stat(node); os.IsNotExist(err) {
				node = "node.exe"
			}
			return exec.CommandContext(ctx, node, append([]string{script}, args...)...)
		}
	}
	return exec.CommandContext(ctx, path, args...)
}
