package gateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The local gateway serves only the settings' keys, never a provider key or
// gateway setting from the launching shell, from its own directory, and with a
// config file only once the models commands wrote one.
func TestCommandEnvironment(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	t.Setenv("PATH", "/usr/bin")
	t.Setenv("ANTHROPIC_API_KEY", "from-shell")
	t.Setenv("OPENAI_API_KEY", "from-shell")
	t.Setenv("OPENROUTER_API_KEY", "from-shell")
	t.Setenv("ANTHROPIC_AUTH_TOKEN", "from-shell")
	t.Setenv("DARI_GATEWAY_CONFIG", "/elsewhere/dari-gateway.yaml")
	t.Setenv("DARI_AUTO_ROUTING_API_KEY", "from-shell")
	settings := Settings{LocalKey: "gw-key", ProviderKeys: map[string]string{"ANTHROPIC_API_KEY": "saved"}}

	cmd, err := command(settings, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir, _ := Dir()
	for _, want := range []string{"DARI_GATEWAY_KEYS=gw-key", "ANTHROPIC_API_KEY=saved", "PATH=/usr/bin", "PORT=7340"} {
		if !slices.Contains(cmd.Env, want) {
			t.Errorf("env missing %s", want)
		}
	}
	for _, unwanted := range []string{
		"ANTHROPIC_API_KEY=from-shell", "OPENAI_API_KEY=from-shell", "OPENROUTER_API_KEY=from-shell",
		"ANTHROPIC_AUTH_TOKEN=from-shell", "DARI_GATEWAY_CONFIG=/elsewhere/dari-gateway.yaml", "DARI_AUTO_ROUTING_API_KEY=from-shell",
	} {
		if slices.Contains(cmd.Env, unwanted) {
			t.Errorf("env has %s", unwanted)
		}
	}
	if cmd.Dir != dir {
		t.Errorf("dir = %q, want %q", cmd.Dir, dir)
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(dir, "config.json")
	if err := os.WriteFile(config, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	settings.AutoRoutingKey = "dari-key"
	cmd, err = command(settings, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"DARI_GATEWAY_CONFIG=" + config, "DARI_AUTO_ROUTING_API_KEY=dari-key"} {
		if !slices.Contains(cmd.Env, want) {
			t.Errorf("env missing %s", want)
		}
	}
}

// A config file an earlier CLI wrote its chosen models into starts the
// gateway with them as router specs, and the file keeps everything else.
func TestCommandMovesConfigRoutersIntoSpecs(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	p, err := paths()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p.config), 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := `{"routers":{"default":{"models":["anthropic/claude-sonnet-5-5"],"agentModels":{"codex":["openai/gpt-6.2-sol"]}}},"providers":{"local":{"baseUrl":"http://127.0.0.1:1/v1"}}}`
	if err := os.WriteFile(p.config, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := command(Settings{LocalKey: "k"}, nil); err != nil {
		t.Fatal(err)
	}
	spec, err := os.ReadFile(filepath.Join(filepath.Dir(p.config), "routers", "default.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"agents":{"codex":["openai/gpt-6.2-sol"]},"models":["anthropic/claude-sonnet-5-5"],"name":"default"}`; string(spec) != want {
		t.Errorf("spec = %s, want %s", spec, want)
	}
	config, err := os.ReadFile(p.config)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"providers":{"local":{"baseUrl":"http://127.0.0.1:1/v1"}}}`; string(config) != want {
		t.Errorf("config = %s, want %s", config, want)
	}
}

// fakeGatewayArg makes this test binary, run as the gateway, stay up.
const fakeGatewayArg = "stay-up"

// Under the gateway's name this test binary is the fake gateway, never the
// tests again: one the code under test starts itself exits at once.
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == releaseProject {
		if slices.Contains(os.Args[1:], fakeGatewayArg) {
			time.Sleep(time.Minute)
		}
		os.Exit(1)
	}
	os.Exit(m.Run())
}

// fakeGateway installs a program as the gateway binary that never answers
// HTTP, like a gateway still starting, and starts it as Start would. The
// program is this test binary: a system command such as sleep may refuse to
// run under another name, as Ubuntu 26.04's do.
func fakeGateway(t *testing.T) *os.Process {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake gateway is a symlink")
	}
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	p, err := paths()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p.binary), 0o700); err != nil {
		t.Fatal(err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(self, p.binary); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(p.binary, fakeGatewayArg)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	// Reap it as soon as it exits, as the init process does for a gateway
	// started by an earlier dari invocation.
	go func() { _, _ = cmd.Process.Wait() }()
	if err := os.WriteFile(p.pid, []byte(strconv.Itoa(cmd.Process.Pid)), 0o600); err != nil {
		t.Fatal(err)
	}
	return cmd.Process
}

// A gateway that does not answer yet is still running: Stop kills it rather
// than dropping its pid and leaving it behind.
func TestStopKillsGatewayThatDoesNotAnswer(t *testing.T) {
	process := fakeGateway(t)
	p, _ := paths()

	stopped, err := Stop(context.Background())
	if err != nil || !stopped {
		t.Fatalf("Stop = %v, %v; want stopped", stopped, err)
	}
	if gatewayRunning(process.Pid, p.binary) {
		t.Fatal("gateway still running after Stop")
	}
	if _, err := os.Stat(p.pid); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pid file left behind: %v", err)
	}
}

// A gateway that holds the port but does not answer in time is busy, as on a
// computer out of memory: EnsureRunning, which the login item runs every few
// seconds, leaves it serving rather than cutting what it streams.
func TestEnsureRunningLeavesBusyGatewayRunning(t *testing.T) {
	process := fakeGateway(t)
	p, _ := paths()
	port, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = port.Close() })
	previous := localPort
	_, localPort, _ = net.SplitHostPort(port.Addr().String())
	t.Cleanup(func() { localPort = previous })

	if err := EnsureRunning(context.Background(), Settings{}, "dev", func(string) {}); err != nil {
		t.Fatalf("EnsureRunning = %v", err)
	}
	if !gatewayRunning(process.Pid, p.binary) {
		t.Fatal("EnsureRunning stopped a gateway that holds the port")
	}
}

// After `dari update` the installed gateway is newer than the one serving.
// One that is serving sessions keeps serving: only a gateway too old to hand
// off when idle is stopped for it.
func TestEnsureRunningLeavesSessionsOnAnOlderGateway(t *testing.T) {
	for running, kept := range map[string]bool{idleHandoffVersion: true, "1.0.444": false} {
		t.Run(running, func(t *testing.T) {
			// It answers, and never takes a handoff: it is busy.
			process := fakeGateway(t)
			p, _ := paths()
			answering, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			server := &http.Server{Handler: http.NotFoundHandler()}
			go func() { _ = server.Serve(answering) }()
			t.Cleanup(func() { _ = server.Close() })
			previousPort, previousWindow := localPort, launchYieldWindow
			_, localPort, _ = net.SplitHostPort(answering.Addr().String())
			launchYieldWindow = 300 * time.Millisecond
			t.Cleanup(func() { localPort, launchYieldWindow = previousPort, previousWindow })
			for path, content := range map[string]string{versionPath(p): "1.0.500", runningVersionPath(p): running} {
				if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			var said []string
			launch := func() {
				_ = EnsureRunning(context.Background(), Settings{}, "dev", func(line string) { said = append(said, line) })
			}
			launch()

			if got := gatewayRunning(process.Pid, p.binary); got != kept {
				t.Fatalf("gateway on v%s still running = %t, want %t", running, got, kept)
			}
			if !kept {
				return
			}
			if len(said) != 1 || !strings.Contains(said[0], "v1.0.500 starts once") {
				t.Fatalf("said %q", said)
			}
			// The launches right after do not wait on it again.
			launch()
			if len(said) != 1 || !gatewayRunning(process.Pid, p.binary) {
				t.Fatalf("second launch said %q", said)
			}
		})
	}
}

// A pid that now belongs to another program is stale: Stop leaves that
// program alone. The pid file loses a serving gateway that way, or when a
// second start whose gateway found the port taken wrote its own pid, or when
// the file is gone; the process running the gateway binary is still stopped.
func TestStopFindsGatewayThePidFileLost(t *testing.T) {
	for name, lose := range map[string]func(pidFile string) error{
		"another program's pid": func(path string) error {
			return os.WriteFile(path, []byte(strconv.Itoa(os.Getpid())), 0o600)
		},
		"no pid file": os.Remove,
	} {
		t.Run(name, func(t *testing.T) {
			process := fakeGateway(t)
			p, _ := paths()
			if err := lose(p.pid); err != nil {
				t.Fatal(err)
			}

			stopped, err := Stop(context.Background())
			if err != nil || !stopped {
				t.Fatalf("Stop = %v, %v; want stopped", stopped, err)
			}
			if gatewayRunning(process.Pid, p.binary) {
				t.Fatal("gateway still running after Stop")
			}
			if _, err := os.Stat(p.pid); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("stale pid file kept: %v", err)
			}
			// A program that only names the gateway's path is not the gateway.
			other := exec.Command("sh", "-c", "sleep 60; :", p.binary)
			if err := other.Start(); err != nil {
				t.Fatal(err)
			}
			exited := make(chan struct{})
			go func() { _, _ = other.Process.Wait(); close(exited) }()
			t.Cleanup(func() { _ = other.Process.Kill(); <-exited })
			if stopped, err := Stop(context.Background()); err != nil || stopped {
				t.Fatalf("second Stop = %v, %v; want nothing to stop", stopped, err)
			}
			select {
			case <-exited:
				t.Fatal("Stop ended a program that only names the gateway's path")
			case <-time.After(300 * time.Millisecond):
			}
		})
	}
}

// A released CLI installs the gateway from its own release, so the two match;
// a dev build takes the latest.
func TestGatewayReleaseURL(t *testing.T) {
	for version, want := range map[string]string{
		"1.0.290":  "https://api.github.com/repos/mupt-ai/dari/releases/tags/v1.0.290",
		"v1.0.290": "https://api.github.com/repos/mupt-ai/dari/releases/tags/v1.0.290",
		"dev":      "https://api.github.com/repos/mupt-ai/dari/releases/latest",
	} {
		if got := gatewayReleaseURL(version); got != want {
			t.Errorf("gatewayReleaseURL(%q) = %q, want %q", version, got, want)
		}
	}
}

func TestStartFailureIsTheGatewaysOwnLastWord(t *testing.T) {
	log := filepath.Join(t.TempDir(), "gateway.log")
	content := "dari-gateway listening {\"port\":7340}\n" +
		"dari-gateway: Provider API keys were rejected: anthropic (401). Fix or unset each key before starting the gateway.\n" +
		"dari-gateway stores subscription tokens unencrypted; set DARI_GATEWAY_ENCRYPTION_KEY {\"x\":1}\n"
	if err := os.WriteFile(log, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := startFailure(log); got != "Provider API keys were rejected: anthropic (401). Fix or unset each key before starting the gateway." {
		t.Fatalf("reason = %q", got)
	}
	if got := startFailure(filepath.Join(t.TempDir(), "missing.log")); got != "" {
		t.Fatalf("missing log = %q", got)
	}
}

func TestConnectedCommandSyncsToHostedAndRestartsOnChange(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	settings := Settings{LocalKey: "dgw_local", ProviderKeys: map[string]string{"ANTHROPIC_API_KEY": "local-only"}}
	if err := EnsureIdentity(&settings); err != nil {
		t.Fatal(err)
	}
	local, err := command(settings, nil)
	if err != nil {
		t.Fatal(err)
	}
	connected := settings
	connected.Hosted = &Hosted{URL: "https://routing.example", Key: "dari_routing"}
	cmd, err := command(connected, nil)
	if err != nil {
		t.Fatal(err)
	}
	env := strings.Join(cmd.Env, "\n")
	for _, want := range []string{
		"DARI_HOSTED_URL=https://routing.example", "DARI_HOSTED_API_KEY=dari_routing",
		"DARI_GATEWAY_ID=" + settings.GatewayID, "DARI_GATEWAY_ENCRYPTION_KEY=" + settings.EncryptionKey,
	} {
		if !strings.Contains(env, want) {
			t.Fatalf("connected env lacks %s", want)
		}
	}
	// A connected gateway serves hosted keys, never the local mode's.
	if strings.Contains(env, "local-only") || strings.Contains(strings.Join(local.Env, "\n"), "DARI_HOSTED_URL") {
		t.Fatal("local and connected environments mixed")
	}
	if !strings.Contains(strings.Join(local.Env, "\n"), "DARI_GATEWAY_ENCRYPTION_KEY=") {
		t.Fatal("local gateway does not encrypt its tokens")
	}
	if fingerprint(settings) == fingerprint(connected) || strings.Contains(fingerprint(connected), "dari_routing") {
		t.Fatalf("fingerprints: %q %q", fingerprint(settings), fingerprint(connected))
	}
	saved, _, err := Load()
	if err != nil || saved.GatewayID != settings.GatewayID || saved.EncryptionKey != settings.EncryptionKey {
		t.Fatalf("identity not saved: %+v %v", saved, err)
	}
}

// A paired computer serves Link over its pairing's relay with its device
// token, signed in or not; a signed-in one that is not paired is left to look
// its relay up itself; a paused one connects to no relay. Each change
// restarts it.
func TestCommandServesLinkOverTheRelay(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	base := Settings{LocalKey: "dgw_local"}
	if err := EnsureIdentity(&base); err != nil {
		t.Fatal(err)
	}
	paired := base
	paired.LinkDeviceToken, paired.LinkRelayURL = "ldv_secret", "https://relay.example"
	signedIn := base
	signedIn.Hosted = &Hosted{URL: "https://routing.example", Key: "dari_routing"}
	both := paired
	both.Hosted = signedIn.Hosted
	paused := paired
	paused.LinkPaused = true
	envOf := func(settings Settings) string {
		cmd, err := command(settings, nil)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(cmd.Env, "\n")
	}
	for name, test := range map[string]struct {
		settings  Settings
		want, not []string
	}{
		"paired, not signed in": {paired, []string{"DARI_LINK_RELAY_URL=https://relay.example", "DARI_LINK_DEVICE_TOKEN=ldv_secret", "DARI_GATEWAY_ID=" + base.GatewayID, "DARI_GATEWAY_NAME="}, []string{"DARI_HOSTED_URL"}},
		"signed in":             {signedIn, []string{"DARI_HOSTED_API_KEY=dari_routing"}, []string{"DARI_LINK_RELAY_URL", "DARI_LINK_DEVICE_TOKEN"}},
		"paired and signed in":  {both, []string{"DARI_LINK_RELAY_URL=https://relay.example", "DARI_LINK_DEVICE_TOKEN=ldv_secret", "DARI_HOSTED_API_KEY=dari_routing"}, nil},
		"paused":                {paused, nil, []string{"DARI_LINK_RELAY_URL", "DARI_LINK_DEVICE_TOKEN"}},
		"neither":               {base, nil, []string{"DARI_LINK_RELAY_URL"}},
	} {
		env := envOf(test.settings)
		for _, want := range test.want {
			if !strings.Contains(env, want) {
				t.Errorf("%s: env lacks %s", name, want)
			}
		}
		for _, not := range test.not {
			if strings.Contains(env, not) {
				t.Errorf("%s: env has %s", name, not)
			}
		}
	}
	prints := map[string]bool{}
	for _, settings := range []Settings{base, paired, paused, signedIn, both} {
		print := fingerprint(settings)
		if strings.Contains(print, "ldv_secret") {
			t.Fatalf("fingerprint holds the token: %q", print)
		}
		prints[print] = true
	}
	// Pausing returns to the unpaired gateway; every other change restarts it.
	if len(prints) != 4 || fingerprint(paused) != fingerprint(base) {
		t.Fatalf("fingerprints do not follow Link settings: %v", prints)
	}
}
