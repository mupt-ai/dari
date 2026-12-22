//go:build !windows

package gateway

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/mupt-ai/dari/internal/selfupdate"
	"github.com/mupt-ai/dari/internal/state"
)

func testInstall(t *testing.T) (string, localPaths) {
	t.Helper()
	p := installedGateway(t, "1.0.0")
	for _, k := range []string{"CI", "DARI_CLI_VERSION", "DARI_DISABLE_UPDATE_CHECK", "DARI_NO_UPDATE_CHECK"} {
		t.Setenv(k, "")
	}
	exe := filepath.Join(t.TempDir(), "dari")
	for _, path := range []string{exe, exe + ".auto-update"} {
		if err := os.WriteFile(path, []byte("original"), 0755); err != nil {
			t.Fatal(err)
		}
	}
	return exe, p
}

func TestUpdateRechecksInstallAfterDownload(t *testing.T) {
	exe, _ := testInstall(t)
	updated, err := autoUpdate(t.Context(), exe, "1.0.0", Hosted{}, func(context.Context, string, string) (*selfupdate.Bundle, error) {
		if err := selfupdate.SetAutomatic(false); err != nil {
			t.Fatal(err)
		}
		return &selfupdate.Bundle{Version: "1.0.1", CLI: []byte("new"), Gateway: []byte("new")}, nil
	})
	b, _ := os.ReadFile(exe)
	if err != nil || updated != "" || string(b) != "original" || InstalledVersion() != "1.0.0" {
		t.Fatal("applied update despite opt-out", err)
	}
}

// Release CI already has a compiled gateway. Run it in a disposable install
// on a private port and test both a real handoff and failed-start recovery.
func TestGatewayUpdateHandoff(t *testing.T) {
	binary := os.Getenv("DARI_TEST_GATEWAY_BINARY")
	if binary == "" {
		t.Skip("set DARI_TEST_GATEWAY_BINARY to a compiled gateway")
	}
	data, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	for _, broken := range []bool{false, true} {
		name := "upgrade"
		if broken {
			name = "rollback"
		}
		t.Run(name, func(t *testing.T) {
			exe, p := testInstall(t)
			port, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			old := localPort
			_, localPort, _ = net.SplitHostPort(port.Addr().String())
			defer func() { localPort = old }()
			port.Close()
			settings := Settings{LocalKey: "test"}
			if err := Save(settings); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p.binary, data, 0755); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if _, err := Stop(context.Background()); err != nil {
					t.Error(err)
				}
			}()
			if err := startAndWait(t.Context(), p, settings, func(msg string) { t.Log(msg) }); err != nil {
				t.Fatal(err)
			}
			// Keep an idle connection open throughout the update. It must
			// neither count as an active request nor hold shutdown open.
			idle, err := net.Dial("tcp", "127.0.0.1:"+localPort)
			if err != nil {
				t.Fatal(err)
			}
			defer idle.Close()
			before, _ := os.ReadFile(p.pid)
			next := data
			wantVersion, wantCLI := "1.0.1", "updated"
			if broken {
				next = []byte("broken executable")
				wantVersion, wantCLI = "1.0.0", "original"
			}
			updated, err := autoUpdate(t.Context(), exe, "1.0.0", Hosted{}, func(_ context.Context, _, installed string) (*selfupdate.Bundle, error) {
				if installed != "1.0.0" {
					t.Fatal("gateway skipped")
				}
				return &selfupdate.Bundle{Version: "1.0.1", CLI: []byte("updated"), Gateway: next}, nil
			})
			after, _ := os.ReadFile(p.pid)
			cli, _ := os.ReadFile(exe)
			if (updated != "") == broken || (err != nil) != broken || string(before) == string(after) || string(cli) != wantCLI || RunningVersion() != wantVersion || InstalledVersion() != wantVersion || !Healthy(t.Context()) {
				t.Fatalf("updated=%q, err=%v, pid=%s -> %s, cli=%s, installed=%s running=%s", updated, err, before, after, cli, InstalledVersion(), RunningVersion())
			}
		})
	}
}

// The launch after `dari update` finds a newer gateway installed than the one
// serving. A real gateway with a request in flight keeps serving it, and
// hands off to the new one once the request is done.
func TestGatewayUpdateHandoffWaitsForSessions(t *testing.T) {
	binary := os.Getenv("DARI_TEST_GATEWAY_BINARY")
	if binary == "" {
		t.Skip("set DARI_TEST_GATEWAY_BINARY to a compiled gateway")
	}
	data, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	_, p := testInstall(t)
	port, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	oldPort, oldRetry := localPort, yieldRetryInterval
	_, localPort, _ = net.SplitHostPort(port.Addr().String())
	yieldRetryInterval = 0
	defer func() { localPort, yieldRetryInterval = oldPort, oldRetry }()
	port.Close()
	settings := Settings{LocalKey: "test"}
	if err := Save(settings); err != nil {
		t.Fatal(err)
	}
	install := func(version string) {
		if err := os.WriteFile(versionPath(p), []byte(version), 0600); err != nil {
			t.Fatal(err)
		}
	}
	install(idleHandoffVersion)
	if err := os.WriteFile(p.binary, data, 0755); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := Stop(context.Background()); err != nil {
			t.Error(err)
		}
	}()
	if err := startAndWait(t.Context(), p, settings, func(msg string) { t.Log(msg) }); err != nil {
		t.Fatal(err)
	}
	// A request whose body is still arriving, as a session mid-turn has.
	session, err := net.Dial("tcp", "127.0.0.1:"+localPort)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	if _, err := session.Write([]byte("POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{")); err != nil {
		t.Fatal(err)
	}
	install("1.0.999")
	serving, _ := os.ReadFile(p.pid)

	if err := EnsureRunning(t.Context(), settings, "dev", func(msg string) { t.Log(msg) }); err != nil {
		t.Fatal(err)
	}
	if pid, _ := os.ReadFile(p.pid); string(pid) != string(serving) || RunningVersion() != idleHandoffVersion || !Healthy(t.Context()) {
		t.Fatalf("a gateway with a request in flight was replaced: pid %s -> %s, running %s", serving, pid, RunningVersion())
	}

	session.Close()
	// The gateway notices the closed request and checks for a handoff once a second.
	for range 5 {
		if err := EnsureRunning(t.Context(), settings, "dev", func(msg string) { t.Log(msg) }); err != nil {
			t.Fatal(err)
		}
		if RunningVersion() == "1.0.999" {
			break
		}
	}
	if pid, _ := os.ReadFile(p.pid); string(pid) == string(serving) || RunningVersion() != "1.0.999" || !Healthy(t.Context()) {
		t.Fatalf("an idle gateway was not replaced: pid %s -> %s, running %s", serving, pid, RunningVersion())
	}
}

func TestResumeOnlyRunningConnection(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	settings := Settings{GatewayID: "test"}
	hosted := Hosted{URL: "https://example.test", Key: "test"}
	current := settings
	current.Hosted = &hosted
	running := fingerprint(current)
	other := Hosted{URL: hosted.URL, Key: "other"}
	if resumeConnection(&settings, running, other) == nil || settings.Hosted != nil {
		t.Fatal("switched accounts")
	}
	if _, _, err := state.EnsureRoutingKey("scope", func() (string, error) { return hosted.Key, nil }); err != nil {
		t.Fatal(err)
	}
	if err := resumeConnection(&settings, running, other); err != nil || fingerprint(settings) != running {
		t.Fatal("did not restore the current connection", err)
	}
}

func TestCLIOnlyUpdateReturnsItsOwnVersion(t *testing.T) {
	exe, _ := testInstall(t)
	version, err := autoUpdate(t.Context(), exe, "1.0.0", Hosted{}, func(context.Context, string, string) (*selfupdate.Bundle, error) {
		return &selfupdate.Bundle{Version: "1.0.1", CLI: []byte("new")}, nil
	})
	if err != nil || version != "1.0.1" || InstalledVersion() != "1.0.0" {
		t.Fatalf("version=%q err=%v", version, err)
	}
}
