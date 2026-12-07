package cli

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLocalHarnessLaunchSyntax(t *testing.T) {
	for _, name := range agentNames() {
		for _, tc := range []struct {
			args   []string
			model  string
			native []string
		}{
			{[]string{"--local", "inkling-2-mini", "--", "--model"}, "inkling-2-mini", []string{"--", "--model"}},
			{[]string{"mcp", "add", "--local"}, "", []string{"mcp", "add", "--local"}},
			{[]string{"--", "--local", "inkling-2-mini"}, "", []string{"--", "--local", "inkling-2-mini"}},
			{[]string{"--local", "--", "--model"}, "inkling-2-mini", []string{"--", "--model"}},
			{[]string{"--local", "fix the bug"}, "inkling-2-mini", []string{"fix the bug"}},
			{[]string{}, "", []string{}},
		} {
			l, ok := parseAgentLaunch(append([]string{name}, tc.args...))
			if !ok || l.localModel != tc.model || !reflect.DeepEqual(l.args, tc.native) {
				t.Errorf("%s %v: got %+v", name, tc.args, l)
			}
		}
	}
}

// An unreachable, incompatible or redirecting listener must never silently
// turn an explicit local session into a hosted launch.
func TestLocalEngineBorrowsOnlyRequestedModel(t *testing.T) {
	var requested atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			t.Errorf("unexpected %s", r.URL.Path)
		}
		requested.Add(1)
		fmt.Fprint(w, `{"data":[{"id":"installed","context_window":12345}]}`)
	}))
	defer server.Close()
	t.Setenv("DARI_INFERENCE_PORT", strings.Split(server.URL, ":")[2])
	t.Setenv("DARI_INFERENCE_SOURCE", t.TempDir())
	s := localSession{dir: t.TempDir()}
	base, window, err := s.engine(context.Background(), agentLaunch{localModel: "installed"}, io.Discard)
	if base != server.URL || window != 12345 || err != nil {
		t.Fatalf("borrow: %s %d %v", base, window, err)
	}
	s.close()
	if _, _, err = s.engine(context.Background(), agentLaunch{localModel: "missing"}, io.Discard); err == nil || !strings.Contains(err.Error(), "dari local pull missing") {
		t.Fatalf("mismatched model: %v", err)
	}
	if requested.Load() != 2 {
		t.Fatal("borrowed engine did not survive session teardown")
	}
}

// Every session uses one engine on the port, so the weights load once: the
// first session starts it there, and it outlives that session for the next.
func TestLocalSessionsShareOneEngine(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no local engine on Windows")
	}
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := strconv.Itoa(free.Addr().(*net.TCPAddr).Port)
	free.Close()
	source, tmp := t.TempDir(), t.TempDir()
	t.Setenv("TMPDIR", tmp)
	t.Setenv("DARI_INFERENCE_PORT", port)
	t.Setenv("DARI_INFERENCE_SOURCE", source)
	// A stand-in engine: it records how it was started and serves the model list.
	script := `#!/bin/sh
echo "$$ $* $DARI_ENGINE_SESSIONS" > "$(dirname "$0")/started"
exec python3 -c '
import http.server, os, sys
class Models(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{\"data\":[{\"id\":\"m\",\"context_window\":4096}]}")
server = http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Models)
open(os.environ["DARI_SESSION_PORT_FILE"], "w").write(sys.argv[1])
server.serve_forever()' "$4"
`
	if err := os.WriteFile(filepath.Join(source, "dari-inference"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	for i := range 2 {
		s := localSession{dir: t.TempDir()}
		base, window, err := s.engine(context.Background(), agentLaunch{localModel: "m"}, io.Discard)
		s.close()
		if base != "http://127.0.0.1:"+port || window != 4096 || err != nil {
			t.Fatalf("session %d: %s %d %v", i, base, window, err)
		}
	}
	started, err := os.ReadFile(filepath.Join(source, "started"))
	if err != nil {
		t.Fatal(err)
	}
	fields := strings.Fields(string(started))
	if pid, _ := strconv.Atoi(fields[0]); pid > 0 {
		if engine, err := os.FindProcess(pid); err == nil {
			defer engine.Kill()
		}
	}
	if want := []string{"run", "m", "--port", port, filepath.Join(os.TempDir(), "dari-engine-"+port+".lock")}; !reflect.DeepEqual(fields[1:], want) {
		t.Errorf("engine started with %q, want %q", fields[1:], want)
	}
}

// A new user has no runtime to ask and no way to learn a model's name except
// this list, so it must answer from the catalog the CLI ships.
func TestListNamesSupportedModelsBeforeAnyPull(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("local inference requires an Apple Silicon Mac")
	}
	t.Setenv("HOME", t.TempDir())
	t.Setenv("DARI_INFERENCE_SOURCE", "")
	var out strings.Builder
	cmd := newRootCmd("1.2.3")
	cmd.SetArgs([]string{"local", "list"})
	cmd.SetOut(&out)
	cmd.SetErr(io.Discard)
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if want := "NAME            STATUS\ninkling-2-mini  not installed\nqwen4-35b-a3b   not installed\n"; out.String() != want {
		t.Errorf("printed %q, want %q", out.String(), want)
	}
}

// A launch offers its model in this computer's gateway only while it runs.
func TestLocalSessionOffersItsModelUntilItEnds(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	s := localSession{dir: t.TempDir(), base: "http://127.0.0.1:1", window: 16384}
	if err := s.offer("inkling-2-mini"); err != nil {
		t.Fatal(err)
	}
	entries, _ := filepath.Glob(filepath.Join(os.Getenv("DARI_CONFIG_DIR"), "gateway", "local-models", "*.json"))
	data, _ := os.ReadFile(strings.Join(entries, ""))
	if len(entries) != 1 || !strings.Contains(string(data), `"id":"local/inkling-2-mini"`) || !strings.Contains(string(data), `"contextWindow":16384`) {
		t.Fatalf("offered %v: %s", entries, data)
	}
	s.close()
	if left, _ := filepath.Glob(filepath.Join(os.Getenv("DARI_CONFIG_DIR"), "gateway", "local-models", "*")); len(left) != 0 {
		t.Fatalf("left behind: %v", left)
	}
}
