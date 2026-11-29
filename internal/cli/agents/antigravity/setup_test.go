package antigravity

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

// exported is what a shell exports after reading the profile.
func exported(t *testing.T, home, profile string) string {
	t.Helper()
	command := exec.Command("bash", "-c", `. "$1"; printf %s "$AGY_LLM_GATEWAY_URL $AGY_LLM_GATEWAY_API_KEY"`, "bash", profile)
	command.Env = []string{"HOME=" + home, "PATH=" + os.Getenv("PATH")}
	out, err := command.Output()
	if err != nil {
		t.Fatalf("read %s in a shell: %v", profile, err)
	}
	return string(out)
}

func TestSetupGivesShellsTheGatewayAndRemoveRestoresTheProfiles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("setup writes shell profiles")
	}
	home := t.TempDir()
	// A profile whose last line has no newline, and a login profile bash
	// would stop reading if setup created .bash_profile beside it.
	before := map[string]string{".bashrc": "alias ll='ls -l'", ".profile": "export EDITOR=vi\n"}
	for name, content := range before {
		if err := os.WriteFile(filepath.Join(home, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	profiles, err := Profiles(home, "/bin/bash", "")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{filepath.Join(home, ".bashrc"), filepath.Join(home, ".profile")}; profiles[0] != want[0] || profiles[1] != want[1] {
		t.Fatalf("profiles = %v, want %v", profiles, want)
	}

	// A second setup moves to another router without a second profile line.
	if err := Setup(home, profiles, "https://routing.dari.dev/rtr_a", "key_a"); err != nil {
		t.Fatal(err)
	}
	if err := Setup(home, profiles, "https://routing.dari.dev/rtr_b", "it's a key"); err != nil {
		t.Fatal(err)
	}
	if !IsSetUp(home) {
		t.Fatal("not set up after Setup")
	}
	for _, profile := range profiles {
		if got, want := exported(t, home, profile), "https://routing.dari.dev/rtr_b it's a key"; got != want {
			t.Fatalf("%s exports %q, want %q", profile, got, want)
		}
	}

	removed, err := RemoveSetup(home, "")
	if err != nil || !removed {
		t.Fatalf("RemoveSetup = %v, %v", removed, err)
	}
	if IsSetUp(home) {
		t.Fatal("still set up after RemoveSetup")
	}
	before[".bashrc"] += "\n"
	for name, content := range before {
		data, err := os.ReadFile(filepath.Join(home, name))
		if err != nil || string(data) != content {
			t.Fatalf("%s = %q, %v; want %q", name, data, err, content)
		}
	}
	if removed, err := RemoveSetup(home, ""); err != nil || removed {
		t.Fatalf("second RemoveSetup = %v, %v", removed, err)
	}
}

func TestProfilesFollowTheShell(t *testing.T) {
	home := t.TempDir()
	zsh, err := Profiles(home, "/opt/homebrew/bin/zsh", filepath.Join(home, "zsh"))
	if err != nil || len(zsh) != 1 || zsh[0] != filepath.Join(home, "zsh", ".zshrc") {
		t.Fatalf("zsh profiles = %v, %v", zsh, err)
	}
	// A shell whose profile setup does not know is refused, not guessed at.
	if _, err := Profiles(home, "/usr/bin/fish", ""); err == nil {
		t.Fatal("fish profiles: no error")
	}
}
