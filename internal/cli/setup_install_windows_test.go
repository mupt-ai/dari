package cli

import (
	"context"
	"os/exec"
	"strings"
	"testing"
)

func TestOrderedWindowsNpmInstaller(t *testing.T) {
	path, err := exec.LookPath("npm.cmd")
	if err != nil {
		t.Fatal(err)
	}
	spec := setupInstallers["openclaw"]
	spec.args = []string{"npm", "--version"}
	result, err := spec.command(context.Background(), path).CombinedOutput()
	if err != nil || strings.TrimSpace(string(result)) == "" {
		t.Fatalf("npm.cmd: %s %v", result, err)
	}
}
