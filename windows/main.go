// Dari for Windows: Dari Link's tray app, as Dari for Mac is its menu bar app.
// The tray shows whether this computer is serving Dari Link and the plans on
// it, and the Dari window, a page this program serves on the loopback address
// and Edge shows as an app window, signs plans in and out and shows their
// usage. Everything it does it asks of the bundled dari CLI.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func main() {
	args := os.Args[1:]
	// Opened again, or by a dari://pair link: the running copy takes it. Two
	// launches at once cannot both start, the first to ask owns the tray.
	if len(args) == 1 && args[0] == "--after-update" {
		deadline := time.Now().Add(30 * time.Second)
		for !firstInstance() {
			if time.Now().After(deadline) {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	} else if !firstInstance() {
		yieldForeground()
		for range 10 {
			if forward(args) {
				return
			}
			time.Sleep(300 * time.Millisecond)
		}
		return
	}
	cli, err := dariPath()
	if err != nil {
		fail(err)
	}
	srv := newServer(execRunner(cli), openBrowser)
	srv.setup = func(agent string) error { return openSetup(cli, agent) }
	if err := srv.listen(); err != nil {
		fail(err)
	}
	defer forget()
	platformMain(srv, args)
}

func fail(err error) {
	message("Dari", err.Error())
	os.Exit(1)
}

// dariPath is the dari CLI this app ships, in bin next to it, else one on the PATH.
func dariPath() (string, error) {
	if path := os.Getenv("DARI_CLI"); path != "" {
		return path, nil
	}
	name := "dari"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	if exe, err := os.Executable(); err == nil {
		bundled := filepath.Join(filepath.Dir(exe), "bin", name)
		if _, err := os.Stat(bundled); err == nil {
			return bundled, nil
		}
	}
	if path, err := exec.LookPath(name); err == nil {
		return path, nil
	}
	if runtime.GOOS == "windows" {
		// The usual cause: Dari.exe was opened from inside the zip, which runs
		// it alone from a temporary folder.
		return "", fmt.Errorf("Dari was opened without the files it came with. Right-click the Dari zip, choose Extract All, then open Dari from the extracted folder.")
	}
	return "", fmt.Errorf("Dari is missing from this app. Reinstall Dari.")
}

// A run of the app tells the next where it is, so a second launch, or a
// dari://pair link, reaches the first instead of starting another tray icon.
type instance struct{ Host, Token string }

func instancePath() string {
	dir, err := os.UserCacheDir()
	if err != nil {
		dir = os.TempDir()
	}
	return filepath.Join(dir, "Dari", "app.json")
}

func remember(srv *server) error {
	path := instancePath()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, _ := json.Marshal(instance{Host: srv.host, Token: srv.token})
	return os.WriteFile(path, data, 0o600)
}

func forget() { _ = os.Remove(instancePath()) }

// forward gives a run already serving what this launch is for, and reports
// whether there was one: a stale file from a run that crashed is not one.
func forward(args []string) bool {
	data, err := os.ReadFile(instancePath())
	if err != nil {
		return false
	}
	var running instance
	if json.Unmarshal(data, &running) != nil || running.Host == "" {
		return false
	}
	path, body := "/api/show", []byte("{}")
	if len(args) == 1 && args[0] == "--sync-update" {
		path = "/api/update/request"
	} else if len(args) == 1 && strings.HasPrefix(args[0], "dari:") {
		path = "/api/pair-link"
		body, _ = json.Marshal(map[string]string{"url": args[0]})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+running.Host+path, bytes.NewReader(body))
	if err != nil {
		return false
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Dari-Token", running.Token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode == http.StatusOK
}

// quit ends what would start the gateway, a start or a pairing under way
// included, and waits a moment for it to be gone: the stop that follows is
// then the last word.
func (s *server) quit() {
	s.mu.Lock()
	s.quitting = true
	s.mu.Unlock()
	s.stopWork()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		s.mu.Lock()
		busy := s.starting || s.signIn == "working"
		s.mu.Unlock()
		if !busy {
			return
		}
	}
}

// settingUp is whether the gateway is being started, or installed, now.
func (s *server) settingUp() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.starting || s.signIn == "working"
}

// gatewayStartTime is how long starting the gateway may take. The first start
// downloads it, about 40 MB.
const gatewayStartTime = 10 * time.Minute

// tend reads the status and, on a computer that is set up, starts the gateway
// if it is not running: nothing else keeps it running here, so the app does,
// from login. The start runs on its own, since a first one is a download, and
// one at a time: pairing starts the gateway too. It tries again no sooner than
// a minute after a try ended.
func (s *server) tend(ctx context.Context) (linkStatus, error) {
	s.mu.Lock()
	s.lookForNewer()
	quitting := s.quitting
	s.mu.Unlock()
	if quitting {
		// Quit stops serving: nothing starts it again from here.
		return readStatus(ctx, s.run)
	}
	status, err := readStatus(ctx, s.run)
	if err != nil || !status.setUp() {
		if err == nil {
			s.mu.Lock()
			s.stopped = "" // signed out: a start that failed no longer applies
			s.mu.Unlock()
		}
		return status, err
	}
	// Paired here or earlier with the CLI: either way it opens at login.
	s.mu.Lock()
	login := !s.atLogin
	s.atLogin = true
	s.mu.Unlock()
	if login {
		s.onPaired()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// A running gateway is still started once each time the app opens: that
	// is what replaces the one an older Dari left running after an update.
	if status.Gateway == "running" && s.checked {
		s.stopped = ""
		return status, nil
	}
	if s.quitting || s.starting || s.updating || s.signIn == "working" || time.Since(s.started) < time.Minute {
		return status, nil
	}
	s.starting = true
	go func() {
		ctx, cancel := context.WithTimeout(s.work, gatewayStartTime)
		defer cancel()
		_, err := s.run(ctx, "gateway", "start")
		s.mu.Lock()
		s.starting, s.started, s.stopped = false, time.Now(), ""
		if err != nil {
			// Not checked yet: it is tried again, and the reason stays shown.
			s.stopped = "Dari could not start on this computer: " + err.Error()
		} else {
			s.checked = true
		}
		s.mu.Unlock()
		s.onChange()
	}()
	return status, nil
}
