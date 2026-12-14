package agents

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestOrderedWindowsLaunch(t *testing.T) {
	node, err := exec.LookPath("node.exe")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "Agent Tools")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	shim := filepath.Join(dir, "agent.cmd")
	if err := os.WriteFile(shim, []byte("@ECHO off\r\n\"%_prog%\" \"%dp0%\\agent.js\" %*\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "agent.js"), []byte(`process.stdout.write(process.argv[2])`), 0600); err != nil {
		t.Fatal(err)
	}
	arg := `{"prompt":"100% & | %PATH%"}`
	cmd := AgentCommand(context.Background(), shim, arg)
	if !strings.EqualFold(cmd.Path, node) {
		t.Fatal(cmd.Path)
	}
	if out, err := cmd.CombinedOutput(); err != nil || string(out) != arg {
		t.Fatalf("%s: %v", out, err)
	}
}
