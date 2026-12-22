package main

import (
	"context"
	_ "embed"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"fyne.io/systray"
	"github.com/mupt-ai/dari/internal/selfupdate"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

//go:embed icons/tray.ico
var trayOn []byte

//go:embed icons/tray-off.ico
var trayOff []byte

// maxPlans is how many plans the tray lists; the Dari window has them all.
const maxPlans = 8

// platformMain is the tray: whether this computer is serving Dari Link, who it
// serves, the plans on it, and the few controls a non-developer needs.
func platformMain(srv *server, args []string) {
	exe, err := os.Executable()
	if err != nil {
		fail(err)
	}
	// dari:// links open this app, and a paired computer serves after a restart
	// without a thought.
	_ = registerProtocol(exe)
	// A window left by an earlier run shows that run's page, which nothing
	// serves any more.
	closeWindow(true)
	if err := remember(srv); err != nil {
		fail(err)
	}
	srv.onShow = showWindow(srv)
	// Only the packaged CLI and its own tray can be replaced as a pair.
	if cli, err := dariPath(); err == nil && os.Getenv("DARI_CLI") == "" &&
		strings.EqualFold(exe, selfupdate.TrayPath(cli)) && selfupdate.Managed(cli) {
		srv.canUpdate = func() bool { return openWindow() == 0 && selfupdate.Automatic() }
		srv.onUpdated = func() bool {
			cmd := exec.Command(exe, "--after-update")
			if err := cmd.Start(); err != nil {
				return false // The running tray stays available until the next login.
			}
			_ = cmd.Process.Release()
			systray.Quit()
			return true
		}
	}
	srv.onPaired = func() { _ = runAtLogin(exe) }
	changed := make(chan struct{}, 1)
	srv.onChange = func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
	systray.Run(func() { ready(srv, args, changed) }, func() { closeWindow(false) })
}

func ready(srv *server, args []string, changed <-chan struct{}) {
	systray.SetIcon(trayOff)
	systray.SetTooltip("Dari")

	headline := systray.AddMenuItem("Starting…", "")
	headline.Disable()
	who := systray.AddMenuItem("", "")
	who.Disable()
	who.Hide()
	signIn := systray.AddMenuItem("Sign In To Dari…", "")
	signIn.Hide()
	update := systray.AddMenuItem("", "")
	update.Hide()
	systray.AddSeparator()
	header := systray.AddMenuItem("Plans On This Computer", "")
	header.Disable()
	none := systray.AddMenuItem("No Plans Yet", "")
	none.Disable()
	var plans [maxPlans]*systray.MenuItem
	for i := range plans {
		plans[i] = systray.AddMenuItem("", "")
		plans[i].Disable()
		plans[i].Hide()
	}
	manage := systray.AddMenuItem("Manage…", "")
	automatic := systray.AddMenuItemCheckbox("Automatic Updates", "", selfupdate.Automatic())
	if srv.canUpdate == nil {
		automatic.Hide()
	}
	systray.AddSeparator()
	quit := systray.AddMenuItem("Quit Dari", "")

	show := srv.onShow
	refresh := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		status, err := srv.tend(ctx)
		if err != nil {
			headline.SetTitle(err.Error())
			systray.SetIcon(trayOff)
			return
		}
		if newer := srv.newerVersion(); newer != "" {
			update.SetTitle("Dari " + newer + " Is Available…")
			update.Show()
		} else {
			update.Hide()
		}
		state := status.state()
		if state == stateOnline {
			systray.SetIcon(trayOn)
		} else {
			systray.SetIcon(trayOff)
		}
		if status.needsSignIn() {
			headline.SetTitle("Not Signed In")
			who.Hide()
			signIn.Show()
		} else {
			headline.SetTitle(state.title())
			if srv.settingUp() && state == stateOff {
				headline.SetTitle("Setting Up…")
			}
			signIn.Hide()
			if status.UserEmail != "" {
				who.SetTitle("Signed In As " + status.UserEmail)
				who.Show()
			} else {
				who.Hide()
			}
		}
		if len(status.Plans) == 0 {
			none.Show()
		} else {
			none.Hide()
		}
		for i, slot := range plans {
			if i < len(status.Plans) {
				plan := status.Plans[i]
				slot.SetTitle(planTitle(plan.Provider, plan.Label, plan.AccountEmail))
				slot.Show()
			} else {
				slot.Hide()
			}
		}
	}

	go func() {
		// A dari://pair link that started this run, or a first launch with nothing set up.
		if len(args) == 1 {
			if args[0] == "--sync-update" {
				srv.requestUpdate()
			} else if link, ok := parsePairLink(args[0]); ok {
				srv.receive(link)
				show()
			}
		}
		// The menu is listened to on its own: a click made while nothing is
		// listening is lost, and a refresh runs the CLI.
		go func() {
			for {
				select {
				case <-signIn.ClickedCh:
					show()
				case <-manage.ClickedCh:
					show()
				case <-automatic.ClickedCh:
					enable := !selfupdate.Automatic()
					if err := selfupdate.SetAutomatic(enable); err != nil {
						message("Dari", err.Error())
					} else if enable {
						automatic.Check()
					} else {
						automatic.Uncheck()
					}
				case <-update.ClickedCh:
					_ = srv.open(downloadURL)
				case <-quit.ClickedCh:
					// Quitting stops serving: the gateway would otherwise go on
					// answering apps with nothing on screen to say so. Opening
					// Dari again starts it.
					srv.quit()
					ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
					_, _ = srv.run(ctx, "gateway", "stop")
					cancel()
					systray.Quit()
					return
				}
			}
		}()
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		refresh()
		if status, err := readStatus(context.Background(), srv.run); err == nil && !status.setUp() && len(args) == 0 {
			show()
		}
		for {
			select {
			case <-ticker.C:
			case <-changed:
			}
			refresh()
		}
	}()
}

// MARK: The Dari window

// showWindow brings the Dari window forward, opening it first if need be: an
// Edge app window with a profile of its own, so closing it ends it and
// opening it again is a new one. Where Edge is missing, the default browser.
func showWindow(srv *server) func() {
	return func() {
		if focusWindow() {
			return
		}
		edge := edgePath()
		if edge == "" {
			_ = openBrowser(srv.windowURL())
			return
		}
		cache, err := os.UserCacheDir()
		if err != nil {
			cache = os.TempDir()
		}
		cmd := exec.Command(edge,
			"--app="+srv.windowURL(),
			"--window-size=520,700",
			"--user-data-dir="+filepath.Join(cache, "Dari", "window"),
			"--no-first-run", "--no-default-browser-check")
		if cmd.Start() == nil {
			go func() { _ = cmd.Wait() }()
		}
	}
}

func edgePath() string {
	for _, root := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles")} {
		if root == "" {
			continue
		}
		path := filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe")
		if _, err := os.Stat(path); err == nil {
			return path
		}
	}
	return ""
}

var (
	user32           = windows.NewLazySystemDLL("user32.dll")
	findWindow       = user32.NewProc("FindWindowW")
	postMessage      = user32.NewProc("PostMessageW")
	showWindowProc   = user32.NewProc("ShowWindow")
	setForegroundWin = user32.NewProc("SetForegroundWindow")
)

// openWindow is the open Dari window, or 0.
func openWindow() uintptr {
	class, _ := syscall.UTF16PtrFromString("Chrome_WidgetWin_1")
	title, _ := syscall.UTF16PtrFromString("Dari")
	hwnd, _, _ := findWindow.Call(uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)))
	return hwnd
}

// closeWindow closes the Dari window if it is open: its page is served by
// this app, so it is of no use once the app has quit. With wait it returns
// once the window is gone, so a window opened next is not taken for the closing
// one; quitting does not wait, so a launch that follows is not left talking to
// an app that is going.
func closeWindow(wait bool) {
	hwnd := openWindow()
	if hwnd == 0 {
		return
	}
	postMessage.Call(hwnd, 0x0010, 0, 0) // WM_CLOSE
	for i := 0; wait && i < 40 && openWindow() == hwnd; i++ {
		time.Sleep(50 * time.Millisecond)
	}
}

// focusWindow brings the open Dari window forward, and reports whether there is one.
func focusWindow() bool {
	hwnd := openWindow()
	if hwnd == 0 {
		return false
	}
	showWindowProc.Call(hwnd, 9) // SW_RESTORE
	setForegroundWin.Call(hwnd)
	return true
}

// MARK: Windows settings

// registerProtocol makes dari:// links, which Dari Link opens, start this app.
func registerProtocol(exe string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\dari`, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if err := key.SetStringValue("", "URL:Dari"); err != nil {
		return err
	}
	if err := key.SetStringValue("URL Protocol", ""); err != nil {
		return err
	}
	command, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\dari\shell\open\command`, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer command.Close()
	return command.SetStringValue("", `"`+exe+`" "%1"`)
}

// runAtLogin starts this app when the user signs in to Windows.
func runAtLogin(exe string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Run`, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	return key.SetStringValue("Dari", `"`+exe+`"`)
}

// message tells the user something when there is no window to say it in.
func message(title, text string) {
	t, _ := syscall.UTF16PtrFromString(strings.TrimSpace(title))
	m, _ := syscall.UTF16PtrFromString(text)
	_, _ = windows.MessageBox(0, m, t, windows.MB_OK|windows.MB_ICONERROR)
}
