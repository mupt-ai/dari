package gateway

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
)

// loginItemLabel names the launchd agent that keeps the gateway running.
const loginItemLabel = "dev.dari.gateway"

// launchctl runs launchctl; tests replace it so none touches this
// computer's launchd.
var launchctl = func(args ...string) ([]byte, error) {
	return exec.Command("launchctl", args...).CombinedOutput()
}

func loginItemPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("find home directory: %w", err)
	}
	return filepath.Join(home, "Library", "LaunchAgents", loginItemLabel+".plist"), nil
}

func loginItemDomain() string {
	return "gui/" + strconv.Itoa(os.Getuid())
}

// InstallLoginItem makes this computer keep its gateway running from login
// on, by running `executable gateway run` under launchd, which starts it
// again whenever it exits: an agent run directly, or a desktop app, routes
// through the gateway with no launcher to start it. It reports whether the
// item is new. It only writes the item, which launchd starts at the next login.
func InstallLoginItem(executable string) (bool, error) {
	path, err := loginItemPath()
	if err != nil {
		return false, err
	}
	dir, err := Dir()
	if err != nil {
		return false, err
	}
	logPath := filepath.Join(dir, "launchd.log")
	environment := ""
	for _, name := range []string{"PATH", "DARI_CONFIG_DIR", "DARI_GATEWAY_PORT", "DARI_ROUTING_URL"} {
		if value := os.Getenv(name); value != "" {
			environment += "\t\t<key>" + name + "</key>\n\t\t<string>" + xmlText(value) + "</string>\n"
		}
	}
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>` + loginItemLabel + `</string>
	<key>ProgramArguments</key>
	<array>
		<string>` + xmlText(executable) + `</string>
		<string>gateway</string>
		<string>run</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardOutPath</key>
	<string>` + xmlText(logPath) + `</string>
	<key>StandardErrorPath</key>
	<string>` + xmlText(logPath) + `</string>
` + envBlock(environment) + `</dict>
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
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return false, err
	}
	if err := os.WriteFile(path, []byte(plist), 0o644); err != nil {
		return false, fmt.Errorf("write %s: %w", path, err)
	}
	return isNew, nil
}

func xmlText(text string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(text))
	return buf.String()
}

func envBlock(entries string) string {
	if entries == "" {
		return ""
	}
	return "\t<key>EnvironmentVariables</key>\n\t<dict>\n" + entries + "\t</dict>\n"
}

// RemoveLoginItem stops the gateway being kept running and reports whether
// it was.
func RemoveLoginItem() (bool, error) {
	path, err := loginItemPath()
	if err != nil {
		return false, err
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	_, _ = launchctl("bootout", loginItemDomain()+"/"+loginItemLabel)
	if err := os.Remove(path); err != nil {
		return false, err
	}
	return true, nil
}
