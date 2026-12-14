package gateway

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/selfupdate"
	"github.com/mupt-ai/dari/internal/state"
)

// Keep the original path. On Linux /proc/self/exe follows the old inode
// during replacement, even when starting the next gateway.
var updaterPath, _ = os.Executable()

// ScheduleUpdate reports whether automatic updates handle this install.
// Only the detached worker waits for locks or talks to the network.
func ScheduleUpdate(version string) bool {
	if !selfupdate.Eligible(version, updaterPath) {
		return false
	}
	// The Windows tray owns both executables.
	if runtime.GOOS != "windows" && selfupdate.Due() {
		cmd := exec.Command(updaterPath, "update", "--auto")
		detach(cmd)
		if cmd.Start() == nil {
			go func() { _ = cmd.Wait() }()
		}
	}
	return true
}

// Serialize the short handoff with a launcher's normal check/start. The
// updater downloads and stages everything before acquiring this lock.
func lifecycleLock(p localPaths) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(p.pid), 0700); err != nil {
		return nil, err
	}
	return state.LockFile(p.pid + ".lock")
}

// AutoUpdate is run by the installed CLI, including bin/dari.exe in a
// Windows bundle. Reconstruct the connection only for a running hosted
// gateway and only if the new process would have the same identity.
func AutoUpdate(ctx context.Context, version string, hosted Hosted) (bool, error) {
	return autoUpdate(ctx, updaterPath, version, hosted, selfupdate.LatestBundle)
}

func autoUpdate(ctx context.Context, exe, version string, hosted Hosted, fetch func(context.Context, string, string) (*selfupdate.Bundle, error)) (bool, error) {
	if !selfupdate.Eligible(version, exe) {
		return false, nil
	}
	original, err := os.Stat(exe)
	if err != nil {
		return false, err
	}
	unlock, err := selfupdate.BeginCheck()
	if unlock == nil {
		return false, err
	}
	defer unlock()
	p, err := paths()
	if err != nil {
		return false, err
	}
	installed := InstalledVersion()
	b, err := fetch(ctx, version, installed)
	if err != nil || b == nil {
		return false, err
	}
	var files []*selfupdate.Replacement
	defer func() {
		for _, f := range files {
			f.Cleanup()
		}
	}()
	stage := func(path string, data []byte) error {
		r, err := selfupdate.Stage(path, data)
		if err == nil {
			files = append(files, r)
		}
		return err
	}
	if err := stage(exe, b.CLI); err != nil {
		return false, err
	}
	if b.Tray != nil {
		if err := stage(selfupdate.TrayPath(exe), b.Tray); err != nil {
			return false, err
		}
	}
	changeGateway := b.Gateway != nil
	if changeGateway {
		if err := stage(p.binary, b.Gateway); err != nil {
			return false, err
		}
		if err := stage(versionPath(p), []byte(b.Version)); err != nil {
			return false, err
		}
	}

	release, err := lifecycleLock(p)
	if err != nil {
		return false, err
	}
	defer release()
	current, err := os.Stat(exe)
	if err != nil || !os.SameFile(original, current) || InstalledVersion() != installed || !selfupdate.Eligible(version, exe) {
		return false, err
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	var restart *Settings
	if changeGateway && (gatewayPid(p.binary) != 0 || listening(ctx)) {
		settings, ok, err := Load()
		if err != nil || !ok {
			return false, err
		}
		if err := resumeConnection(&settings, runningFingerprint(), hosted); err != nil {
			return false, err
		}
		if err := yieldGateway(p); err != nil {
			return false, err
		}
		restart = &settings
	}
	// Once the previous process has yielded, finish even if the check times out.
	err = selfupdate.ReplaceAll(files, func() error {
		if restart != nil {
			if err := startAndWait(context.Background(), p, *restart, func(string) {}); err != nil {
				_, stopErr := stop(context.Background())
				return errors.Join(err, stopErr)
			}
		}
		return nil
	})
	if err != nil && restart != nil {
		err = errors.Join(err, startAndWait(context.Background(), p, *restart, func(string) {}))
	}
	return err == nil, err
}

// A background check must never open a browser, provision a key or switch
// accounts. Match the running gateway against existing local credentials only.
func resumeConnection(settings *Settings, running string, hosted Hosted) error {
	if fingerprint(*settings) == running {
		return nil
	}
	if strings.HasPrefix(running, "connected:") {
		keys, err := state.CachedRoutingKeys()
		if err != nil {
			return err
		}
		for _, key := range append(keys, hosted.Key) {
			if key == "" {
				continue
			}
			candidate := *settings
			candidate.Hosted = &Hosted{URL: hosted.URL, Key: key}
			if fingerprint(candidate) == running {
				settings.Hosted = candidate.Hosted
				return nil
			}
		}
	}
	return errors.New("gateway configuration changed during update")
}

// The gateway itself can see both open HTTP streams and calls from Link.
// A busy, old or unmanaged gateway never accepts a handoff. Never signal or
// force-stop it. Removing the request cancels it before the gateway claims it.
func yieldGateway(p localPaths) error {
	raw, err := os.ReadFile(p.pid)
	if err != nil {
		return err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 || !gatewayRunning(pid, p.binary) {
		return errors.New("cannot identify the local gateway")
	}
	request := p.pid + ".update"
	if err := os.WriteFile(request, []byte(fmt.Sprintf("%d %d", pid, time.Now().Add(4*time.Second).UnixMilli())), 0600); err != nil {
		return err
	}
	for range 40 {
		if _, err := os.Stat(request); errors.Is(err, os.ErrNotExist) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := os.Remove(request); !errors.Is(err, os.ErrNotExist) {
		return errors.New("gateway did not accept an idle update")
	}
	if !waitForExit(context.Background(), pid, p.binary, startTimeout) || listening(context.Background()) {
		return errors.New("gateway is still running")
	}
	_ = os.Remove(p.pid)
	clearRunning()
	return nil
}
