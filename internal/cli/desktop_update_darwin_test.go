package cli

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDesktopFollowsOnlyNewerCLI(t *testing.T) {
	dir := t.TempDir()
	app := filepath.Join(dir, "Dari.app")
	contents := filepath.Join(app, "Contents")
	if err := os.MkdirAll(contents, 0700); err != nil {
		t.Fatal(err)
	}
	plist := `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.dari.app</string><key>CFBundleShortVersionString</key><string>1.0.2</string></dict></plist>`
	if err := os.WriteFile(filepath.Join(contents, "Info.plist"), []byte(plist), 0600); err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"1.0.1", "1.0.2", "v1.0.3"} {
		woke := false
		err := syncInstalledApps(t.Context(), version, []string{dir}, func(path string) error { woke = path == app; return nil })
		if err != nil || woke != (version == "v1.0.3") {
			t.Fatalf("%s: woke=%t err=%v", version, woke, err)
		}
	}
}
