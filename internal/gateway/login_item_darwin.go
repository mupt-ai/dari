package gateway

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// loginItemLabel names the launchd agent that starts the gateway at login.
const loginItemLabel = "dev.dari.gateway"

func loginItemPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("find home directory: %w", err)
	}
	return filepath.Join(home, "Library", "LaunchAgents", loginItemLabel+".plist"), nil
}

// InstallLoginItem makes this computer start its gateway when the user logs
// in, by running `executable gateway start`: an agent run directly, or a
// desktop app, routes through the gateway with no launcher to start it. It
// reports whether the item is new. launchd reads it at the next login; the
// gateway is already running now, started by the setup that installs this.
func InstallLoginItem(executable string) (bool, error) {
	path, err := loginItemPath()
	if err != nil {
		return false, err
	}
	var escaped bytes.Buffer
	if err := xml.EscapeText(&escaped, []byte(executable)); err != nil {
		return false, err
	}
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>` + loginItemLabel + `</string>
	<key>ProgramArguments</key>
	<array>
		<string>` + escaped.String() + `</string>
		<string>gateway</string>
		<string>start</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
</dict>
</plist>
`
	existing, err := os.ReadFile(path)
	if err == nil && string(existing) == plist {
		return false, nil
	}
	isNew := errors.Is(err, os.ErrNotExist)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return false, fmt.Errorf("create %s: %w", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(plist), 0o644); err != nil {
		return false, fmt.Errorf("write %s: %w", path, err)
	}
	return isNew, nil
}

// RemoveLoginItem stops the gateway starting at login and reports whether it
// did before.
func RemoveLoginItem() (bool, error) {
	path, err := loginItemPath()
	if err != nil {
		return false, err
	}
	err = os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}
