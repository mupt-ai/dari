package gateway

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

// AutoUpdate returns the installed CLI release or an empty string for no change.
// It runs in the installed CLI, including bin/dari.exe in a
// Windows bundle. Reconstruct the connection only for a running hosted
// gateway and only if the new process would have the same identity.
func AutoUpdate(ctx context.Context, version string, hosted Hosted) (string, error) {
	return autoUpdate(ctx, updaterPath, version, hosted, selfupdate.LatestBundle)
}

func autoUpdate(ctx context.Context, exe, version string, hosted Hosted, fetch func(context.Context, string, string) (*selfupdate.Bundle, error)) (string, error) {
	if !selfupdate.Eligible(version, exe) {
		return "", nil
	}
	original, err := os.Stat(exe)
	if err != nil {
		return "", err
	}
	unlock, err := selfupdate.BeginCheck()
	if unlock == nil {
		return "", err
	}
	defer unlock()
	p, err := paths()
	if err != nil {
		return "", err
	}
	installed := InstalledVersion()
	b, err := fetch(ctx, version, installed)
	if err != nil || b == nil {
		return "", err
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
		return "", err
	}
	if b.Tray != nil {
		if err := stage(selfupdate.TrayPath(exe), b.Tray); err != nil {
			return "", err
		}
	}
	changeGateway := b.Gateway != nil
	if changeGateway {
		if err := stage(p.binary, b.Gateway); err != nil {
			return "", err
		}
		if err := stage(versionPath(p), []byte(b.Version)); err != nil {
			return "", err
		}
	}

	release, err := lifecycleLock(p)
	if err != nil {
		return "", err
	}
	defer release()
	current, err := os.Stat(exe)
	if err != nil || !os.SameFile(original, current) || InstalledVersion() != installed || !selfupdate.Eligible(version, exe) {
		return "", err
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	var restart *Settings
	takesOver := handsOver(p)
	if changeGateway && (findGateway(p) != 0 || listening(ctx)) {
		settings, ok, err := Load()
		if err != nil || !ok {
			return "", err
		}
		if err := resumeConnection(&settings, runningFingerprint(), hosted); err != nil {
			return "", err
		}
		if !takesOver {
			if err := yieldGateway(p, 4*time.Second); err != nil {
				return "", err
			}
		}
		restart = &settings
	}
	// Once the previous process has yielded, finish even if the check times out.
	err = selfupdate.ReplaceAll(files, func() error {
		if restart != nil && takesOver {
			return replaceRunning(p, *restart)
		}
		if restart != nil {
			if err := startAndWait(context.Background(), p, *restart, func(string) {}); err != nil {
				_, stopErr := stop(context.Background())
				return errors.Join(err, stopErr)
			}
		}
		return nil
	})
	// A gateway the new one could not take over from is still serving.
	if err != nil && restart != nil && !listening(context.Background()) {
		err = errors.Join(err, startAndWait(context.Background(), p, *restart, func(string) {}))
	}
	if err != nil {
		return "", err
	}
	return b.Version, nil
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

var errGatewayBusy = errors.New("gateway did not accept an idle update")

// The gateway itself can see both open HTTP streams and calls from Link.
// A busy, old or unmanaged gateway never accepts a handoff within window.
// Never signal or force-stop it. Removing the request cancels it before the
// gateway claims it.
func yieldGateway(p localPaths, window time.Duration) error {
	pid, err := servingPid(p)
	if err != nil {
		return err
	}
	if pid == 0 {
		return errors.New("cannot identify the local gateway")
	}
	request := p.pid + ".update"
	expires := time.Now().Add(window)
	if err := os.WriteFile(request, []byte(fmt.Sprintf("%d %d", pid, expires.UnixMilli())), 0600); err != nil {
		return err
	}
	for time.Now().Before(expires) {
		if _, err := os.Stat(request); errors.Is(err, os.ErrNotExist) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := os.Remove(request); !errors.Is(err, os.ErrNotExist) {
		return errGatewayBusy
	}
	if !waitForExit(context.Background(), pid, p.binary, startTimeout) || listening(context.Background()) {
		return errors.New("gateway is still running")
	}
	_ = os.Remove(p.pid)
	clearRunning()
	return nil
}
