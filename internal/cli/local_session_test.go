package cli

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLocalHarnessLaunchSyntax(t *testing.T) {
	for _, name := range AgentNames() {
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
	if want := []string{"run", "m", "--port", port, filepath.Join(os.TempDir(), "dari-engine-m.lock")}; !reflect.DeepEqual(fields[1:], want) {
		t.Errorf("engine started with %q, want %q", fields[1:], want)
	}
}

// A model whose port another model holds still runs one engine on this
// computer: the first session starts it on a free port, and the next finds it
// there, so both sessions' requests reach one queue.
func TestLocalSessionsShareOneEnginePerModel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no local engine on Windows")
	}
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"data":[{"id":"other","context_window":8192}]}`)
	}))
	defer other.Close()
	source, tmp := t.TempDir(), t.TempDir()
	t.Setenv("TMPDIR", tmp)
	t.Setenv("DARI_INFERENCE_PORT", strings.Split(other.URL, ":")[2])
	t.Setenv("DARI_INFERENCE_SOURCE", source)
	script := `#!/bin/sh
echo "$$ $* $DARI_ENGINE_SESSIONS" >> "$(dirname "$0")/started"
exec python3 -c '
import http.server, os, sys
class Models(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{\"data\":[{\"id\":\"m\",\"context_window\":4096}]}")
server = http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Models)
open(os.environ["DARI_SESSION_PORT_FILE"], "w").write(str(server.server_port))
server.serve_forever()' "$4"
`
	if err := os.WriteFile(filepath.Join(source, "dari-inference"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	var bases []string
	for i := range 2 {
		s := localSession{dir: t.TempDir()}
		base, window, err := s.engine(context.Background(), agentLaunch{localModel: "m"}, io.Discard)
		defer s.close()
		if base == other.URL || window != 4096 || err != nil {
			t.Fatalf("session %d: %s %d %v", i, base, window, err)
		}
		bases = append(bases, base)
	}
	started, err := os.ReadFile(filepath.Join(source, "started"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(started)), "\n")
	for _, line := range lines {
		if pid, _ := strconv.Atoi(strings.Fields(line)[0]); pid > 0 {
			if engine, err := os.FindProcess(pid); err == nil {
				defer engine.Kill()
			}
		}
	}
	if len(lines) != 1 || bases[0] != bases[1] {
		t.Fatalf("sessions reached %v through %d engines", bases, len(lines))
	}
	if want := []string{"run", "m", "--port", "0", filepath.Join(os.TempDir(), "dari-engine-m.lock")}; !reflect.DeepEqual(strings.Fields(lines[0])[1:], want) {
		t.Errorf("engine started with %q, want %q", strings.Fields(lines[0])[1:], want)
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
	t.Setenv("HF_HUB_CACHE", t.TempDir())
	var out strings.Builder
	cmd := newRootCmd("1.2.3")
	cmd.SetArgs([]string{"local", "list"})
	cmd.SetOut(&out)
	cmd.SetErr(io.Discard)
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if want := "NAME                  STATUS\ninkling-2-mini        model and runtime not installed\nmuse-glimmer-1.5-30b  model and runtime not installed\nqwen4-35b-a3b         model and runtime not installed\n"; out.String() != want {
		t.Errorf("printed %q, want %q", out.String(), want)
	}
}

// A launch offers its model in this computer's gateway only while it runs.
func TestLocalSessionOffersItsModelUntilItEnds(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	s := localSession{dir: t.TempDir(), base: "http://127.0.0.1:1", window: 16384}
	if err := s.offer("inkling-2-mini", false); err != nil {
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

// The port file names the model's engine only while that engine runs.
func TestLocalSessionTrustsPortFileOnlyWhileItsEngineRuns(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no local engine on Windows")
	}
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"data":[{"id":"other","context_window":8192}]}`)
	}))
	defer other.Close()
	troubled := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer troubled.Close()
	source := t.TempDir()
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("DARI_INFERENCE_PORT", strings.Split(other.URL, ":")[2])
	t.Setenv("DARI_INFERENCE_SOURCE", source)
	if err := os.WriteFile(filepath.Join(source, "dari-inference"), []byte("#!/bin/sh\ntouch \"$(dirname \"$0\")/started\"\n"), 0755); err != nil {
		t.Fatal(err)
	}
	dead := exec.Command("true")
	if err := dead.Run(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		pid     int
		started bool
	}{
		// Its engine still runs: report it rather than load the weights again.
		{"running", os.Getpid(), false},
		// Its engine is gone and another program has the port: start one.
		{"stale", dead.Process.Pid, true},
	} {
		os.Remove(filepath.Join(source, "started"))
		named := strings.Split(troubled.URL, ":")[2] + " " + strconv.Itoa(tc.pid)
		if err := os.WriteFile(localSessions("m")+".port", []byte(named), 0600); err != nil {
			t.Fatal(err)
		}
		s := localSession{dir: t.TempDir()}
		_, _, err := s.engine(context.Background(), agentLaunch{localModel: "m"}, io.Discard)
		s.close()
		if reported := err != nil && strings.Contains(err.Error(), troubled.URL); reported == tc.started {
			t.Errorf("%s: got %v", tc.name, err)
		}
		if _, err := os.Stat(filepath.Join(source, "started")); (err == nil) != tc.started {
			t.Errorf("%s: started an engine: %v, want %v", tc.name, err == nil, tc.started)
		}
	}
}
