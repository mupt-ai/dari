package gateway

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoginItemRoundTrip(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	path := filepath.Join(home, "Library", "LaunchAgents", "dev.dari.gateway.plist")

	if added, err := InstallLoginItem("/opt/a&b/dari"); err != nil || !added {
		t.Fatalf("install = %v, %v", added, err)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "<string>/opt/a&amp;b/dari</string>") {
		t.Fatalf("plist = %s", body)
	}
	// macOS reads it as a property list with the command to run at login.
	if output, err := exec.Command("plutil", "-extract", "ProgramArguments", "json", "-o", "-", path).Output(); err != nil ||
		strings.TrimSpace(string(output)) != `["\/opt\/a&b\/dari","gateway","start"]` {
		t.Fatalf("ProgramArguments = %s, %v", output, err)
	}
	// Unchanged, it is not new; a moved Dari rewrites it without calling it new.
	if added, err := InstallLoginItem("/opt/a&b/dari"); err != nil || added {
		t.Fatalf("second install = %v, %v", added, err)
	}
	if added, err := InstallLoginItem("/usr/local/bin/dari"); err != nil || added {
		t.Fatalf("moved install = %v, %v", added, err)
	}
	if body, _ := os.ReadFile(path); !strings.Contains(string(body), "/usr/local/bin/dari") {
		t.Fatalf("plist after move = %s", body)
	}

	if removed, err := RemoveLoginItem(); err != nil || !removed {
		t.Fatalf("remove = %v, %v", removed, err)
	}
	if removed, err := RemoveLoginItem(); err != nil || removed {
		t.Fatalf("second remove = %v, %v", removed, err)
	}
}
