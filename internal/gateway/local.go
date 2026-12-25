package gateway

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/selfupdate"
)

// binaryName is the gateway's file: on Windows, which runs only .exe files,
// dari-gateway.exe.
var binaryName = releaseProject + exeSuffix

// releaseProject is the gateway's name in a release: its archives are
// dari-gateway_<version>_<os>_<arch>.tar.gz on every platform, Windows
// included, so the archive is never looked up by the .exe file name.
const releaseProject = "dari-gateway"

// maxLogBytes is how large the gateway's log grows before a start moves it
// aside to gateway.log.1, replacing the one moved there before.
const maxLogBytes = 10 << 20

// localPort is where a local gateway listens, on loopback only:
// DARI_GATEWAY_PORT, else 7340. Another port keeps a second gateway, such as
// a test's, apart from the one this computer runs.
var localPort = cmp.Or(strings.TrimSpace(os.Getenv("DARI_GATEWAY_PORT")), "7340")

// LocalURL is a local gateway's base URL.
func LocalURL() string {
	return "http://127.0.0.1:" + localPort
}

// inheritedEnv are the only variables a local gateway takes from the shell
// that starts it: what a process needs to run and reach the network. Provider
// credentials are never among them, so a key exported in the shell for some
// other tool is never billed; the local gateway serves only the keys saved in
// its settings and its connected subscriptions. Names are matched
// case-insensitively, as Windows treats them.
var inheritedEnv = []string{
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TZ",
	"SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
	"DARI_AUTO_ROUTING_URL",
}

type localPaths struct {
	binary, db, config, log, pid string
}

func paths() (localPaths, error) {
	dir, err := Dir()
	if err != nil {
		return localPaths{}, err
	}
	return localPaths{
		binary: filepath.Join(dir, "bin", binaryName),
		db:     filepath.Join(dir, "gateway.db"),
		config: filepath.Join(dir, "config.json"),
		log:    filepath.Join(dir, "gateway.log"),
		pid:    filepath.Join(dir, "gateway.pid"),
	}, nil
}

// LogPath is where a local gateway started in the background logs.
func LogPath() (string, error) {
	p, err := paths()
	return p.log, err
}

// install downloads the gateway for this machine from the CLI's own release,
// so the two always match, and returns its version. Unreleased builds take
// the latest release.
func install(ctx context.Context, cliVersion string) (string, error) {
	p, err := paths()
	if err != nil {
		return "", err
	}
	version, err := selfupdate.Install(ctx, cliVersion, gatewayReleaseURL(cliVersion), releaseProject, p.binary)
	if err != nil {
		return "", err
	}
	// Recorded so a CLI on another version knows to replace it.
	if err := os.WriteFile(versionPath(p), []byte(bareVersion(version)), 0o600); err != nil {
		return "", err
	}
	return version, nil
}

// InstalledVersion is the version of the installed gateway, "" when unknown
// (installed before versions were recorded, or not installed).
func InstalledVersion() string {
	p, err := paths()
	if err != nil {
		return ""
	}
	raw, err := os.ReadFile(versionPath(p))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func versionPath(p localPaths) string {
	return p.binary + ".version"
}

func bareVersion(version string) string {
	return strings.TrimPrefix(strings.TrimSpace(version), "v")
}

// releasesURL lists the releases the gateway installs from.
var releasesURL = selfupdate.ReleasesURL

func gatewayReleaseURL(cliVersion string) string {
	if !selfupdate.IsReleaseVersion(cliVersion) {
		return releasesURL + "/latest"
	}
	return releasesURL + "/tags/v" + strings.TrimPrefix(cliVersion, "v")
}

// EnsureInstalled installs the gateway when it is missing.
func EnsureInstalled(ctx context.Context, cliVersion string, progress func(string)) error {
	p, err := paths()
	if err != nil {
		return err
	}
	release, err := lifecycleLock(p)
	if err != nil {
		return err
	}
	defer release()
	_, err = ensureInstalled(ctx, cliVersion, progress)
	return err
}

// ensureInstalled installs the gateway when it is missing, and replaces it
// when a released CLI finds it on an older version, so `dari update` updates
// both. A newer gateway is never replaced. Only the signed updater manages the CLI.
// It reports whether it replaced an installed gateway. A failed update keeps
// the installed gateway rather than failing the launch.
func ensureInstalled(ctx context.Context, cliVersion string, progress func(string)) (bool, error) {
	p, err := paths()
	if err != nil {
		return false, err
	}
	if _, err := os.Stat(p.binary); errors.Is(err, os.ErrNotExist) {
		progress("Installing Dari Gateway")
		version, err := install(ctx, cliVersion)
		if err != nil {
			return false, fmt.Errorf("install Dari Gateway: %w", err)
		}
		progress("Dari Gateway " + version + " installed")
		return false, nil
	} else if err != nil {
		return false, err
	}
	installed := InstalledVersion()
	if !selfupdate.IsReleaseVersion(cliVersion) || installed == bareVersion(cliVersion) {
		return false, nil
	}
	// A newer app may share this gateway with a pinned or managed CLI.
	if selfupdate.IsReleaseVersion(installed) && selfupdate.IsNewerVersion(installed, cliVersion) {
		return false, nil
	}
	progress("Updating Dari Gateway to v" + bareVersion(cliVersion))
	version, err := install(ctx, cliVersion)
	if err != nil {
		if _, gone := os.Stat(p.binary); gone != nil {
			// The update took the installed one away and could not put it back.
			return false, fmt.Errorf("update Dari Gateway: %w", err)
		}
		progress("Could not update Dari Gateway (" + err.Error() + "); using the installed one")
		return false, nil
	}
	progress("Dari Gateway " + version + " installed")
	return true, nil
}

// HasDatabase reports whether this computer's gateway has stored anything,
// so plans may be on it even while it is not running.
func HasDatabase() bool {
	p, err := paths()
	if err != nil {
		return false
	}
	_, err = os.Stat(p.db)
	return err == nil
}

// Healthy reports whether a gateway answers at the local URL.
func Healthy(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, LocalURL()+"/v1/models", nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return true
}

// listening reports whether something accepts connections on the local
// gateway's port, answering or not.
func listening(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", "127.0.0.1:"+localPort)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// EnsureRunning starts the local gateway in the background unless one is
// already answering, installing it first when it is missing. progress
// receives one line per step taken.
func EnsureRunning(ctx context.Context, settings Settings, cliVersion string, progress func(string)) error {
	p, err := paths()
	if err != nil {
		return err
	}
	release, err := lifecycleLock(p)
	if err != nil {
		return err
	}
	defer release()
	if err := EnsureIdentity(&settings); err != nil {
		return err
	}
	if _, err := ensureInstalled(ctx, cliVersion, progress); err != nil {
		return err
	}
	// What an update on Windows moved aside goes once nothing runs it.
	if runtime.GOOS == "windows" {
		_ = os.Remove(selfupdate.MovedAside(p.binary))
	}
	// A gateway still starting soon holds the port. Starting another beside
	// it would fail on the port and leave the pid file naming a process that
	// is gone.
	if !Healthy(ctx) && findGateway(p) != 0 {
		for deadline := time.Now().Add(startTimeout); !listening(ctx) && time.Now().Before(deadline); {
			select {
			case <-ctx.Done():
			case <-time.After(200 * time.Millisecond):
			}
			if ctx.Err() != nil {
				break
			}
		}
	}
	// Out of time, nothing is known about the gateway: none is stopped or started.
	if err := ctx.Err(); err != nil {
		return err
	}
	if Healthy(ctx) {
		// The installed binary may be newer than the running process: an
		// update here, or an earlier command that installed without
		// restarting; or it was started connected and is now wanted
		// unconnected, or the other way. Restart the gateway this CLI runs.
		installed, running := InstalledVersion(), RunningVersion()
		sameSettings := runningFingerprint() == fingerprint(settings)
		if !runsOldBinary(installed, running) && sameSettings {
			return nil
		}
		// Stopping it cuts every response it is streaming, in every session on
		// this computer (2026-12-17: `dari update` ended them all), so the new
		// one takes over while it finishes them.
		if handsOver(p) {
			if sameSettings && askedRecently(p) {
				return nil
			}
			err := replaceRunning(p, settings)
			if err == nil {
				return nil
			}
			if !listening(context.WithoutCancel(ctx)) {
				// The new one died after the old one left.
				return startAndWait(ctx, p, settings, progress)
			}
			if !sameSettings {
				return err
			}
			_ = os.WriteFile(busyPath(p), nil, 0o600)
			progress("Dari Gateway v" + running + " keeps running: " + err.Error())
			return nil
		}
		// One before that hands off only while idle; the login item and each
		// launch ask again until it does.
		yielded := false
		if sameSettings && handsOffWhenIdle(running) {
			if askedRecently(p) {
				return nil
			}
			err := yieldGateway(p, launchYieldWindow)
			if errors.Is(err, errGatewayBusy) {
				_ = os.WriteFile(busyPath(p), nil, 0o600)
				progress("Dari Gateway v" + installed + " starts once the sessions using the running one are idle")
				return nil
			}
			yielded = err == nil
		}
		if !yielded {
			stopped, err := stop(ctx)
			if err != nil {
				return err
			}
			if !stopped && Healthy(ctx) {
				progress("A gateway this CLI did not start is answering at " + LocalURL() + "; restart it to use Dari Gateway v" + installed)
				return nil
			}
		}
	} else if findGateway(p) != 0 && listening(ctx) {
		// One that holds the port but is slow to answer is busy, as on a
		// computer out of memory, not broken: stopping it would cut every
		// response it is streaming.
		progress("The local gateway at " + LocalURL() + " is slow to answer; leaving it running")
		return nil
	} else if err := ctx.Err(); err != nil {
		// Out of time mid-probe, nothing is known: none is stopped.
		return err
	} else if _, err := stop(ctx); err != nil {
		// One that never takes the port is replaced.
		return err
	}
	return startAndWait(ctx, p, settings, progress)
}

// replaceRunning starts a gateway beside the one serving. Once it is ready it
// takes the port over, and the old one finishes the responses it is streaming
// and exits on its own. A gateway that does not start leaves the old one
// serving. There is no canceling it: stopped as the old one leaves, the new one
// would leave nothing serving. It gives up by itself when it is not ready in
// time (updates.ts), well before replaceTimeout.
func replaceRunning(p localPaths, settings Settings) error {
	old, err := servingPid(p)
	if err != nil {
		return err
	}
	ready := p.pid + ".ready"
	_ = os.Remove(ready)
	defer os.Remove(ready)
	pid, err := spawn(p, settings, "DARI_GATEWAY_REPLACES="+strconv.Itoa(old), "DARI_SESSION_PORT_FILE="+ready)
	if err != nil {
		return err
	}
	for deadline := time.Now().Add(replaceTimeout); time.Now().Before(deadline) && alive(pid); time.Sleep(100 * time.Millisecond) {
		if _, err := os.Stat(ready); err == nil {
			leaving := append(leavingPids(p), old)
			if err := os.WriteFile(leavingPath(p), []byte(strings.Trim(fmt.Sprint(leaving), "[]")), 0o600); err != nil {
				return err
			}
			_ = os.Remove(busyPath(p))
			return record(p, pid, settings)
		}
	}
	if process, err := os.FindProcess(pid); err == nil {
		_ = process.Kill()
	}
	return startError(p)
}

// replaceTimeout is past the longest a gateway takes to start or give up: one
// still there is stuck.
const replaceTimeout = time.Minute

// takeOver replaces the gateway serving, and reports whether it could: one
// that does not hand over is left as it is.
func takeOver(settings Settings) (bool, error) {
	p, err := paths()
	if err != nil {
		return false, err
	}
	release, err := lifecycleLock(p)
	if err != nil {
		return false, err
	}
	defer release()
	if !handsOver(p) {
		return false, nil
	}
	if err := EnsureIdentity(&settings); err != nil {
		return false, err
	}
	return true, replaceRunning(p, settings)
}

// leavingPids are the gateways still finishing responses after another took
// their place. None of them is the one serving.
func leavingPids(p localPaths) []int {
	raw, _ := os.ReadFile(leavingPath(p))
	var pids []int
	for _, field := range strings.Fields(string(raw)) {
		if pid, err := strconv.Atoi(field); err == nil && gatewayRunning(pid, p.binary) {
			pids = append(pids, pid)
		}
	}
	return pids
}

func leavingPath(p localPaths) string {
	return p.pid + ".leaving"
}

// findGateway is the process running this CLI's gateway, 0 when there is none.
func findGateway(p localPaths) int {
	return gatewayPid(p.binary, leavingPids(p))
}

func startAndWait(ctx context.Context, p localPaths, settings Settings, progress func(string)) error {
	if err := Start(settings); err != nil {
		return err
	}
	pid := 0
	if raw, err := os.ReadFile(p.pid); err == nil {
		pid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
	}
	deadline := time.Now().Add(startTimeout)
	for time.Now().Before(deadline) {
		if Healthy(ctx) {
			progress("Local gateway running at " + LocalURL())
			return nil
		}
		// A gateway that refuses its config exits at once; say why without
		// waiting out the deadline.
		if pid > 0 && !alive(pid) {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return startError(p)
}

func startError(p localPaths) error {
	if reason := startFailure(p.log); reason != "" {
		return fmt.Errorf("the local gateway did not start: %s (log: %s)", reason, p.log)
	}
	return fmt.Errorf("the local gateway did not start; see %s", p.log)
}

// startTimeout is how long a gateway has to answer after it starts.
const startTimeout = 20 * time.Second

// startFailure is the reason the gateway gave for not starting: the last
// line it logged as itself without details, such as "Provider API keys were
// rejected: anthropic (401). Fix or unset each key before starting the
// gateway." It never holds a key.
func startFailure(logPath string) string {
	raw, err := os.ReadFile(logPath)
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	for i := len(lines) - 1; i >= 0 && i >= len(lines)-20; i-- {
		line := strings.TrimSpace(lines[i])
		if reason, ok := strings.CutPrefix(line, "dari-gateway: "); ok && !strings.Contains(reason, "{") {
			return reason
		}
	}
	return ""
}

// moveConfigRouters moves the routers CLI versions before 2026-11-11 wrote
// into the config file out into router specs beside it, where the gateway
// reads them now; it refuses a config file that still holds them.
func moveConfigRouters(path string) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var config map[string]json.RawMessage
	if json.Unmarshal(raw, &config) != nil || config["routers"] == nil {
		return nil
	}
	var routers map[string]struct {
		Models      json.RawMessage `json:"models"`
		AgentModels json.RawMessage `json:"agentModels,omitempty"`
	}
	if err := json.Unmarshal(config["routers"], &routers); err != nil {
		return fmt.Errorf("read the routers in %s: %w", path, err)
	}
	dir := filepath.Join(filepath.Dir(path), "routers")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	for id, router := range routers {
		spec := map[string]any{"name": id, "models": router.Models}
		if len(router.AgentModels) > 0 {
			spec["agents"] = router.AgentModels
		}
		// JSON is YAML, so the spec is written as it is.
		data, err := json.Marshal(spec)
		if err != nil {
			return err
		}
		file := filepath.Join(dir, id+".yaml")
		// A spec already there is the user's; it wins.
		if _, err := os.Stat(file); err == nil {
			continue
		}
		if err := os.WriteFile(file, data, 0o600); err != nil {
			return err
		}
	}
	delete(config, "routers")
	data, err := json.Marshal(config)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

// command returns the local gateway process for settings, logging to out.
func command(settings Settings, out io.Writer) (*exec.Cmd, error) {
	p, err := paths()
	if err != nil {
		return nil, err
	}
	if settings.LocalKey == "" {
		return nil, errors.New("the local gateway has no key; run `dari gateway start`")
	}
	env := map[string]string{
		"DARI_GATEWAY_KEYS": settings.LocalKey,
		"DARI_GATEWAY_DB":   p.db,
		"DARI_GATEWAY_HOST": "127.0.0.1",
		"PORT":              localPort,
		// The models engines on this computer serve are offered besides the router's.
		"DARI_GATEWAY_LOCAL_MODELS": localModelsDir(p),
		// Launches with --private, and whether each may leave private mode.
		"DARI_GATEWAY_PRIVATE_SESSIONS": privateSessionsDir(p),
	}
	cli, err := os.Executable()
	if err != nil {
		return nil, err
	}
	env["DARI_LOCAL_CLI"] = cli
	env["DARI_CONFIG_DIR"] = filepath.Dir(filepath.Dir(p.db))
	// The config file sets custom provider endpoints; it is optional.
	if _, err := os.Stat(p.config); err == nil {
		if err := moveConfigRouters(p.config); err != nil {
			return nil, err
		}
		env["DARI_GATEWAY_CONFIG"] = p.config
	}
	if settings.EncryptionKey != "" {
		env["DARI_GATEWAY_ENCRYPTION_KEY"] = settings.EncryptionKey
	}
	if settings.Hosted != nil {
		// A connected gateway serves the user's hosted routers on its plans
		// and hosted keys; the signed-out settings below do not apply.
		env["DARI_HOSTED_URL"] = settings.Hosted.URL
		env["DARI_HOSTED_API_KEY"] = settings.Hosted.Key
		env["DARI_GATEWAY_ID"] = settings.GatewayID
		env["DARI_GATEWAY_NAME"] = ComputerName()
	} else {
		if settings.AutoRoutingKey != "" {
			env["DARI_AUTO_ROUTING_API_KEY"] = settings.AutoRoutingKey
		}
		for name, value := range settings.ProviderKeys {
			env[name] = value
		}
	}
	// Link requests for this computer's plans reach it over the relay its
	// pairing named, with the device token, which wins over a signed-in key.
	// A paused computer does not connect.
	if !settings.LinkPaused {
		if relay := linkRelayURL(settings); relay != "" {
			env["DARI_LINK_RELAY_URL"] = relay
			env["DARI_LINK_DEVICE_TOKEN"] = settings.LinkDeviceToken
			env["DARI_GATEWAY_VERSION"] = InstalledVersion()
			if settings.Hosted == nil {
				// Not signed in: a paired computer still has an identity.
				env["DARI_GATEWAY_ID"] = settings.GatewayID
				env["DARI_GATEWAY_NAME"] = ComputerName()
			}
		}
	}
	env["DARI_GATEWAY_UPDATE_REQUEST"] = p.pid + ".update"
	// Linux has no login item running the CLI. Let the local gateway check
	// periodically even if no one runs another terminal command.
	if runtime.GOOS == "linux" && selfupdate.Managed(updaterPath) && !selfupdate.ChecksDisabled() {
		env["DARI_UPDATE_CLI"] = updaterPath
		env["DARI_CONFIG_DIR"] = filepath.Dir(filepath.Dir(p.db))
		env["DARI_ROUTING_URL"] = os.Getenv("DARI_ROUTING_URL")
	}
	cmd := exec.Command(p.binary)
	cmd.Env = []string{}
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if slices.Contains(inheritedEnv, strings.ToUpper(name)) {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	for name, value := range env {
		cmd.Env = append(cmd.Env, name+"="+value)
	}
	// The gateway's own directory, so a dari-gateway.yaml in the user's
	// working directory is never picked up.
	cmd.Dir = filepath.Dir(p.db)
	cmd.Stdout = out
	cmd.Stderr = out
	return cmd, nil
}

// ComputerName is what this computer is called to its user, such as
// "Ada's MacBook Air" on macOS, else its hostname.
func ComputerName() string {
	if name := MacComputerName(); name != "" {
		return name
	}
	hostname, _ := os.Hostname()
	return hostname
}

// MacComputerName returns the macOS display name, or "" if unavailable.
func MacComputerName() string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	out, err := exec.Command("/usr/sbin/scutil", "--get", "ComputerName").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// Start runs the local gateway in the background, detached from this process.
func Start(settings Settings) error {
	p, err := paths()
	if err != nil {
		return err
	}
	pid, err := spawn(p, settings)
	if err != nil {
		return err
	}
	return record(p, pid, settings)
}

// spawn starts a gateway process, detached from this one.
func spawn(p localPaths, settings Settings, env ...string) (int, error) {
	if err := os.MkdirAll(filepath.Dir(p.log), 0o700); err != nil {
		return 0, err
	}
	if info, err := os.Stat(p.log); err == nil && info.Size() > maxLogBytes {
		if err := os.Rename(p.log, p.log+".1"); err != nil {
			return 0, err
		}
	}
	log, err := os.OpenFile(p.log, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return 0, err
	}
	defer log.Close()
	cmd, err := command(settings, log)
	if err != nil {
		return 0, err
	}
	cmd.Env = append(cmd.Env, env...)
	detach(cmd)
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("start the local gateway: %w", err)
	}
	pid := cmd.Process.Pid
	return pid, cmd.Process.Release()
}

// record names pid as the gateway serving.
func record(p localPaths, pid int, settings Settings) error {
	if err := os.WriteFile(p.pid, []byte(strconv.Itoa(pid)), 0o600); err != nil {
		return err
	}
	if err := markRunning(); err != nil {
		return err
	}
	return os.WriteFile(fingerprintPath(p), []byte(fingerprint(settings)), 0o600)
}

// runsOldBinary reports whether the serving gateway is older than the
// installed binary: running records another version, or none (started before
// versions were recorded). Nothing is compared while the installed version is
// unknown.
func runsOldBinary(installed, running string) bool {
	return installed != "" && running != installed
}

// handsOver reports whether the gateway serving leaves the port to a new one
// while it finishes the responses it is streaming. One that does says so in
// this file, by its pid.
func handsOver(p localPaths) bool {
	raw, err := os.ReadFile(handsOverPath(p))
	if err != nil {
		return false
	}
	pid, err := servingPid(p)
	return err == nil && pid != 0 && strings.TrimSpace(string(raw)) == strconv.Itoa(pid)
}

func handsOverPath(p localPaths) string {
	return p.pid + ".update.now"
}

// idleHandoffVersion is the first gateway that hands off to a newer one when
// it is idle. An older one can only be stopped.
const idleHandoffVersion = "1.0.445"

func handsOffWhenIdle(running string) bool {
	return selfupdate.IsReleaseVersion(running) && selfupdate.CompareVersions(running, idleHandoffVersion) >= 0
}

// A launch waits launchYieldWindow for the gateway to take a handoff, two of
// its once-a-second checks. A busy gateway is then left alone for
// yieldRetryInterval, so the launches and hooks of many sessions do not each
// wait on it.
var (
	launchYieldWindow  = 2 * time.Second
	yieldRetryInterval = time.Minute
)

func busyPath(p localPaths) string {
	return p.pid + ".busy"
}

func askedRecently(p localPaths) bool {
	info, err := os.Stat(busyPath(p))
	return err == nil && time.Since(info.ModTime()) < yieldRetryInterval
}

// markRunning records that a gateway on the installed version is serving, so
// a later launch can tell when the installed binary has moved past it.
func markRunning() error {
	p, err := paths()
	if err != nil {
		return err
	}
	return os.WriteFile(runningVersionPath(p), []byte(InstalledVersion()), 0o600)
}

// clearRunning forgets the serving gateway's version once it has stopped.
func clearRunning() {
	if p, err := paths(); err == nil {
		_ = os.Remove(runningVersionPath(p))
		_ = os.Remove(fingerprintPath(p))
		_ = os.Remove(busyPath(p))
	}
}

// fingerprint is what a gateway start depends on beyond its binary: whether
// it is connected or serving Link, and to which account and gateway ID. A hash, so the
// hosted key is never written down again.
func fingerprint(settings Settings) string {
	link := ""
	if relay := linkRelayURL(settings); relay != "" && !settings.LinkPaused {
		sum := sha256.Sum256([]byte(relay + "\n" + settings.LinkDeviceToken + "\n" + settings.GatewayID))
		link = "+link:" + hex.EncodeToString(sum[:8])
	}
	if settings.Hosted == nil {
		return "local" + link
	}
	sum := sha256.Sum256([]byte(settings.Hosted.URL + "\n" + settings.Hosted.Key + "\n" + settings.GatewayID))
	return "connected:" + hex.EncodeToString(sum[:8]) + link
}

// linkRelayURL is where this gateway connects to serve Link, "" when it does
// not: the relay a paired computer's pairing named. A connected gateway that
// is not paired looks its relay up from hosted Dari itself.
func linkRelayURL(settings Settings) string {
	if settings.LinkDeviceToken != "" {
		return settings.LinkRelayURL
	}
	return ""
}

func fingerprintPath(p localPaths) string {
	return p.pid + ".mode"
}

// runningFingerprint is the serving gateway's fingerprint; one started before
// it was recorded ran unconnected.
func runningFingerprint() string {
	p, err := paths()
	if err != nil {
		return ""
	}
	raw, err := os.ReadFile(fingerprintPath(p))
	if err != nil {
		return "local"
	}
	return strings.TrimSpace(string(raw))
}

// RunningVersion is the version of the gateway serving now, as recorded when
// this CLI started it, or "" when unknown.
func RunningVersion() string {
	p, err := paths()
	if err != nil {
		return ""
	}
	raw, err := os.ReadFile(runningVersionPath(p))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func runningVersionPath(p localPaths) string {
	return p.pid + ".version"
}

// Stop stops a local gateway started in the background, and those it replaced
// that are still finishing responses. It reports whether one was running.
func Stop(ctx context.Context) (bool, error) {
	p, err := paths()
	if err != nil {
		return false, err
	}
	release, err := lifecycleLock(p)
	if err != nil {
		return false, err
	}
	defer release()
	for _, pid := range leavingPids(p) {
		if err := end(ctx, pid, p.binary); err != nil {
			return false, err
		}
	}
	return stop(ctx)
}

func stop(ctx context.Context) (bool, error) {
	p, err := paths()
	if err != nil {
		return false, err
	}
	pid, err := servingPid(p)
	if err != nil {
		return false, err
	}
	if pid == 0 {
		_ = os.Remove(p.pid)
		clearRunning()
		return false, nil
	}
	if err := end(ctx, pid, p.binary); err != nil {
		return false, err
	}
	_ = os.Remove(p.pid)
	clearRunning()
	return true, nil
}

// end asks a gateway to stop, then forces it. It succeeds only once the
// process has exited, so a restart never mistakes the old one for the new.
func end(ctx context.Context, pid int, binary string) error {
	process, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	for _, signal := range stopSignals {
		if err := process.Signal(signal); err != nil && gatewayRunning(pid, binary) {
			return fmt.Errorf("stop the local gateway (pid %d): %w", pid, err)
		}
		if waitForExit(ctx, pid, binary, 5*time.Second) {
			return nil
		}
	}
	return fmt.Errorf("the local gateway (pid %d) did not exit", pid)
}

// servingPid is the process running this CLI's gateway, 0 when there is none.
func servingPid(p localPaths) (int, error) {
	raw, err := os.ReadFile(p.pid)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	// Liveness comes from the process table, not the HTTP probe: a gateway
	// still starting, or slow to answer, is running and must be stopped. A
	// pid that is gone, or now belongs to another program, is stale.
	if err != nil || !gatewayRunning(pid, p.binary) {
		// The pid file can lose a gateway that is still serving: two starts at
		// once, and the one whose gateway found the port taken wrote last. The
		// process running this binary is still this CLI's gateway.
		pid = findGateway(p)
	}
	return pid, nil
}

// runs reports whether a command line is the gateway's: it starts with the
// binary. A program that only names the path (an editor, a shell) is not it.
func runs(command, binary string) bool {
	command = strings.TrimSpace(command)
	return command == binary || strings.HasPrefix(command, binary+" ")
}

func waitForExit(ctx context.Context, pid int, binary string, timeout time.Duration) bool {
	for deadline := time.Now().Add(timeout); time.Now().Before(deadline); {
		if !gatewayRunning(pid, binary) {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(100 * time.Millisecond):
		}
	}
	return !gatewayRunning(pid, binary)
}

// Restart restarts the local gateway so it serves current settings and
// config. A gateway that was not running stays stopped.
func Restart(ctx context.Context, settings Settings, cliVersion string) error {
	if done, err := takeOver(settings); done || err != nil {
		return err
	}
	stopped, err := Stop(ctx)
	if err != nil {
		return err
	}
	if !stopped {
		// Something this CLI did not start in the background, such as
		// a gateway run by hand, holds the port and would keep the old config.
		if Healthy(ctx) {
			return fmt.Errorf("a gateway this CLI did not start is answering at %s; restart it to apply the change", LocalURL())
		}
		return nil
	}
	return EnsureRunning(ctx, settings, cliVersion, func(string) {})
}
