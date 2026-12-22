package selfupdate

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/state"
)

const CheckInterval = time.Hour

// A standalone executable is managed only if install.sh marked it. In
// particular a Homebrew symlink, a pinned download and Dari.app aren't ours.
func Managed(exe string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Base(exe), "dari.exe") && strings.EqualFold(filepath.Base(filepath.Dir(exe)), "bin") && regular(TrayPath(exe))
	}
	return filepath.Base(exe) == "dari" && !strings.Contains(exe, ".app/Contents/") && regular(exe+".auto-update")
}

func TrayPath(cli string) string {
	return filepath.Join(filepath.Dir(filepath.Dir(cli)), "Dari.exe")
}

func regular(path string) bool {
	f, err := os.Lstat(path)
	return err == nil && f.Mode().IsRegular()
}

func autoPath(name string) (string, error) {
	p, err := state.Path()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(p), name), nil
}

// The opt-out belongs to the user and survives reinstalling the binaries.
func SetAutomatic(enabled bool) error {
	p, err := autoPath("disable-auto-update")
	if err != nil {
		return err
	}
	if enabled {
		err = os.Remove(p)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if err = os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return f.Close()
}

func Automatic() bool {
	p, err := autoPath("disable-auto-update")
	if err != nil {
		return false
	}
	_, err = os.Stat(p)
	return errors.Is(err, os.ErrNotExist)
}

func ChecksDisabled() bool {
	return updateCheckDisabled() || os.Getenv("CI") != "" || os.Getenv("DARI_CLI_VERSION") != ""
}

func Eligible(version, exe string) bool {
	if !stable.MatchString(strings.TrimPrefix(version, "v")) || ChecksDisabled() {
		return false
	}
	return Managed(exe) && Automatic()
}

// A separate stamp from the 24h interactive notice. Only the background
// worker takes this lock. Ordinary commands need never wait for the network.
func Due() bool {
	p, err := autoPath("auto-update-check")
	if err != nil {
		return false
	}
	info, err := os.Stat(p)
	return errors.Is(err, os.ErrNotExist) || (err == nil && (time.Since(info.ModTime()) >= CheckInterval || time.Since(info.ModTime()) < 0))
}

// RequestCheck lets an explicit update request wake the Windows tray even
// within the hourly interval. BeginCheck still serializes the actual swap.
func RequestCheck() error {
	p, err := autoPath("auto-update-check")
	if err != nil {
		return err
	}
	if err = os.Remove(p); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func BeginCheck() (func(), error) {
	p, err := autoPath("auto-update-check")
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return nil, err
	}
	unlock, err := state.LockFile(p + ".lock")
	if err != nil {
		return nil, err
	}
	if !Due() {
		unlock()
		return nil, nil
	}
	if err = os.WriteFile(p, nil, 0600); err != nil {
		unlock()
		return nil, err
	}
	return unlock, nil
}

// Replacement stages files next to their destinations. Backups live until
// the new gateway passes its health check. Only replace existing regular
// files, so an unexpected layout is always left for a manual update.
type Replacement struct {
	target, staged, backup string
}

func Stage(target string, data []byte) (*Replacement, error) {
	info, err := os.Lstat(target)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || len(data) == 0 {
		return nil, fmt.Errorf("invalid update for %s", target)
	}
	f, err := os.CreateTemp(filepath.Dir(target), ".dari-next-*")
	if err != nil {
		return nil, err
	}
	r := &Replacement{target: target, staged: f.Name()}
	if _, err = f.Write(data); err == nil {
		err = f.Chmod(info.Mode().Perm())
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		r.Cleanup()
		return nil, err
	}
	return r, nil
}

func (r *Replacement) Cleanup() {
	_ = os.Remove(r.staged)
}

func (r *Replacement) replace() error {
	if runtime.GOOS == "windows" {
		// A running executable can be renamed but not overwritten. The old
		// process may keep this file open until the tray has relaunched.
		old := MovedAside(r.target)
		if err := os.Remove(old); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := os.Rename(r.target, old); err != nil {
			return err
		}
		r.backup = old
		return os.Rename(r.staged, r.target)
	}
	old := r.staged + ".previous"
	if err := os.Link(r.target, old); err != nil {
		return err
	}
	if err := os.Rename(r.staged, r.target); err != nil {
		_ = os.Remove(old)
		return err
	}
	r.backup = old
	return nil
}

// ReplaceAll undoes a partial swap or failed start in reverse order. Never
// discard a backup that couldn't be restored.
func ReplaceAll(files []*Replacement, start func() error) (err error) {
	defer func() {
		failed := err != nil
		for i := len(files) - 1; i >= 0; i-- {
			r := files[i]
			if r.backup == "" {
				continue
			}
			if failed {
				err = errors.Join(err, os.Rename(r.backup, r.target))
			} else {
				_ = os.Remove(r.backup)
			}
		}
	}()
	for _, r := range files {
		if err = r.replace(); err != nil {
			return err
		}
	}
	return start()
}
