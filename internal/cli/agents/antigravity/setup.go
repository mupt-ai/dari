package antigravity

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Antigravity, the CLI and the app alike, takes its model gateway only from
// its environment, so setup keeps the two variables in a file of Dari's that
// the user's shell profile reads: a terminal hands them to `agy`, and the
// Antigravity app reads its environment from a login shell each time it
// starts. The routing key stays out of the profile, which people share.
const (
	gatewayKeyEnv = "AGY_LLM_GATEWAY_API_KEY"
	setupFile     = "dari-gateway.sh"
	profileMark   = "# Dari: Antigravity's model gateway (`dari setup agy --remove` removes it)"
	profileLine   = `[ -r "$HOME/.gemini/` + setupFile + `" ] && . "$HOME/.gemini/` + setupFile + `" ` + profileMark
)

// bashLoginProfiles are the files a login bash reads the first of.
var bashLoginProfiles = []string{".bash_profile", ".bash_login", ".profile"}

func setupPath(home string) string { return filepath.Join(home, ".gemini", setupFile) }

// Profiles are the files the shell reads both in a terminal and as the
// interactive login shell (`-i -l`) the Antigravity app asks for its
// environment. zdotdir is zsh's ZDOTDIR, "" when unset.
func Profiles(home, shell, zdotdir string) ([]string, error) {
	switch filepath.Base(shell) {
	case "zsh":
		if zdotdir == "" {
			zdotdir = home
		}
		// Every interactive zsh reads .zshrc, a login one too.
		return []string{filepath.Join(zdotdir, ".zshrc")}, nil
	case "bash":
		// An interactive login bash reads only its login profile, and any
		// other interactive one only .bashrc.
		login := bashLoginProfiles[0]
		for _, name := range bashLoginProfiles {
			if _, err := os.Stat(filepath.Join(home, name)); err == nil {
				login = name
				break
			}
		}
		return []string{filepath.Join(home, ".bashrc"), filepath.Join(home, login)}, nil
	}
	return nil, fmt.Errorf("setup saves Antigravity's model gateway in a zsh or bash profile, and your shell is %q; set %s and %s in your environment instead",
		shell, gatewayURLEnv, gatewayKeyEnv)
}

// IsSetUp reports whether setup has saved Dari as Antigravity's model gateway.
func IsSetUp(home string) bool {
	_, err := os.Stat(setupPath(home))
	return err == nil
}

// Setup makes Dari the model gateway of `agy` run directly and of the
// Antigravity app: it saves the router and key, and has each profile read
// them.
func Setup(home string, profiles []string, baseURL, key string) error {
	path := setupPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("create %s: %w", filepath.Dir(path), err)
	}
	saved := "# Written by `dari setup agy`: Dari is Antigravity's model gateway.\n" +
		"export " + gatewayURLEnv + "=" + shellQuoted(baseURL) + "\n" +
		"export " + gatewayKeyEnv + "=" + shellQuoted(key) + "\n"
	if err := os.WriteFile(path, []byte(saved), 0o600); err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	for _, profile := range profiles {
		data, err := os.ReadFile(profile)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("read %s: %w", profile, err)
		}
		if strings.Contains(string(data), profileMark) {
			continue
		}
		line := profileLine + "\n"
		if len(data) > 0 && data[len(data)-1] != '\n' {
			line = "\n" + line
		}
		file, err := os.OpenFile(profile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return fmt.Errorf("write %s: %w", profile, err)
		}
		_, err = file.WriteString(line)
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return fmt.Errorf("write %s: %w", profile, err)
		}
	}
	return nil
}

// RemoveSetup takes Dari out of every profile setup may have written and
// deletes what it saved, reporting whether Dari was set up.
func RemoveSetup(home, zdotdir string) (bool, error) {
	profiles, _ := Profiles(home, "zsh", zdotdir)
	profiles = append(profiles, filepath.Join(home, ".bashrc"))
	for _, name := range bashLoginProfiles {
		profiles = append(profiles, filepath.Join(home, name))
	}
	for _, profile := range profiles {
		data, err := os.ReadFile(profile)
		if errors.Is(err, os.ErrNotExist) || (err == nil && !strings.Contains(string(data), profileMark)) {
			continue
		}
		if err != nil {
			return false, fmt.Errorf("read %s: %w", profile, err)
		}
		kept := []string{}
		for _, line := range strings.SplitAfter(string(data), "\n") {
			if !strings.Contains(line, profileMark) {
				kept = append(kept, line)
			}
		}
		if err := os.WriteFile(profile, []byte(strings.Join(kept, "")), 0o644); err != nil {
			return false, fmt.Errorf("write %s: %w", profile, err)
		}
	}
	err := os.Remove(setupPath(home))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func shellQuoted(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}
