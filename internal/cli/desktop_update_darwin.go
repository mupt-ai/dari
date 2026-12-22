package cli

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/internal/selfupdate"
)

// Wake an installed Dari even when it isn't running. Sparkle owns the signed
// bundle; never replace the copy of dari inside it or pass a download URL.
func syncDesktop(ctx context.Context, version string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	return syncInstalledApps(ctx, version, []string{"/Applications", filepath.Join(home, "Applications")}, func(app string) error {
		return exec.CommandContext(ctx, "/usr/bin/open", "-g", "-j", "-a", app, "dari://sync-update").Run()
	})
}

func syncInstalledApps(ctx context.Context, version string, dirs []string, wake func(string) error) error {
	for _, dir := range dirs {
		app := filepath.Join(dir, "Dari.app")
		plist := filepath.Join(app, "Contents", "Info.plist")
		if _, err := os.Stat(plist); os.IsNotExist(err) {
			continue
		}
		read := func(key string) string {
			out, _ := exec.CommandContext(ctx, "/usr/bin/plutil", "-extract", key, "raw", plist).Output()
			return strings.TrimSpace(string(out))
		}
		if read("CFBundleIdentifier") != "dev.dari.app" {
			continue
		}
		installed := read("CFBundleShortVersionString")
		if !selfupdate.IsReleaseVersion(installed) || !selfupdate.IsNewerVersion(version, installed) {
			continue
		}
		if err := wake(app); err != nil {
			return fmt.Errorf("open %s for a signed update: %w", app, err)
		}
	}
	return nil
}
