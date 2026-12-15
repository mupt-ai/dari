//go:build !windows

package cli

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
)

func TestSetupInstallerCoverage(t *testing.T) {
	for _, name := range AgentNames() {
		spec, ok := setupInstallers[name]
		if !ok || len(spec.args) == 0 {
			t.Errorf("missing %s installer", name)
			continue
		}
		if spec.args[0] == "bash" && (!strings.HasPrefix(spec.url, "https://") || len(spec.digest) != 64) {
			t.Errorf("invalid %s installer", name)
		}
	}
}

func TestInstallerRejectsChangedScript(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "changed") }))
	defer server.Close()
	spec := setupInstallers["muse"]
	spec.url = server.URL
	if script, err := spec.script(context.Background()); err == nil || script != nil {
		t.Fatal("accepted unverified script")
	}
}

func TestSetupMissingAgentBeforeRouting(t *testing.T) {
	for _, name := range []string{"hermes", "openclaw"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("HOME", dir)
			t.Setenv("PATH", dir)
			t.Setenv("DARI_GATEWAY_URL", "")
			override := "DARI_" + strings.ToUpper(name) + "_PATH"
			t.Setenv(override, "")
			for _, flag := range []string{"--cli", "--mode=ordered", "--fallback-local"} {
				cmd := newSetupCmd()
				cmd.SetArgs([]string{name, flag})
				cmd.SetIn(strings.NewReader(""))
				cmd.SetErr(io.Discard)
				cmd.SetOut(io.Discard)
				if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), name+" is not installed") || !strings.Contains(err.Error(), "install ") {
					t.Fatalf("%s: %v", flag, err)
				}
			}
			t.Setenv(override, filepath.Join(dir, "missing"))
			if err := ensureSetupAgent(context.Background(), nil, io.Discard, name); err == nil || !strings.Contains(err.Error(), override) {
				t.Fatal(err)
			}
		})
	}
}

func TestSetupInstallAgent(t *testing.T) {
	for _, tc := range []struct{ name, tool, key, want, fail string }{
		{"claude", "npm", "1", "install -g @anthropic-ai/claude-code@2.1.332", ""},
		{"codex", "npm", "1", "install -g @openai/codex@0.172.0", ""},
		{"opencode", "npm", "1", "install -g @opencode/cli@2.0.31", ""},
		{"pi", "npm", "1", "install -g @earendil-works/pi-coding-agent@1.6.0", ""},
		{"muse", "bash", "1", "muse", ""},
		{"agy", "bash", "1", "agy", ""},
		{"grok", "bash", "1", "grok", ""},
		{"hermes", "uv", "1", "tool install --python 3.11 hermes-agent[mcp]==0.19.0", ""},
		{"openclaw", "npm", "1", "install -g openclaw@2026.9.6", ""},
		{"hermes", "uv", "2", "", ""},
		{"openclaw", "npm", "1", "install -g openclaw@2026.9.6", "not on PATH"},
	} {
		t.Run(tc.name+tc.key+tc.fail, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("HOME", dir)
			t.Setenv("PATH", dir)
			t.Setenv("DARI_"+strings.ToUpper(tc.name)+"_PATH", "")
			script := "#!/bin/sh\necho \"$*\" > \"$HOME/args\"\n"
			if tc.tool == "bash" {
				original := setupInstallers[tc.name]
				defer func() { setupInstallers[tc.name] = original }()
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, tc.name) }))
				defer server.Close()
				spec := original
				spec.url = server.URL
				spec.digest = fmt.Sprintf("%x", sha256.Sum256([]byte(tc.name)))
				setupInstallers[tc.name] = spec
				script = "#!/bin/sh\n/bin/cat > \"$HOME/args\"\n"
			}
			if tc.fail == "" {
				script += "/bin/cp \"$0\" \"$HOME/" + tc.name + "\"\n"
			}
			if err := os.WriteFile(filepath.Join(dir, tc.tool), []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			master, slave, err := pty.Open()
			if err != nil {
				t.Fatal(err)
			}
			defer master.Close()
			defer slave.Close()
			if err := pty.Setsize(slave, &pty.Winsize{Rows: 36, Cols: 110}); err != nil {
				t.Fatal(err)
			}
			timer := time.AfterFunc(5*time.Second, func() { master.Close() })
			defer timer.Stop()
			go func() {
				var screen strings.Builder
				buf := make([]byte, 4096)
				for {
					n, err := master.Read(buf)
					if err != nil {
						return
					}
					screen.Write(buf[:n])
					if strings.Contains(screen.String(), "Install & Continue") {
						io.WriteString(master, tc.key)
						io.Copy(io.Discard, master)
						return
					}
				}
			}()
			err = ensureSetupAgent(context.Background(), slave, slave, tc.name)
			args, readErr := os.ReadFile(filepath.Join(dir, "args"))
			if tc.key == "2" {
				if !setupCanceled(err) || !os.IsNotExist(readErr) {
					t.Fatal(err, readErr)
				}
				return
			}
			if readErr != nil || strings.TrimSpace(string(args)) != tc.want {
				t.Fatalf("args %q: %v, %v", args, readErr, err)
			}
			if tc.fail != "" {
				if err == nil || !strings.Contains(err.Error(), tc.fail) {
					t.Fatal(err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := ensureSetupAgent(context.Background(), nil, io.Discard, tc.name); err != nil {
				t.Fatal(err)
			}
		})
	}
}
