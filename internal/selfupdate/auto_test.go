package selfupdate

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type assets map[string][]byte

func (a assets) RoundTrip(r *http.Request) (*http.Response, error) {
	b, ok := a[r.URL.String()]
	if !ok {
		return nil, fmt.Errorf("unexpected download %s", r.URL)
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(b))}, nil
}

func winZip(t *testing.T, names ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, name := range names {
		f, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(f, name); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestSignedUpdate(t *testing.T) {
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	feed := downloads + "/latest/download/dari-update.txt"
	base := downloads + "/download/v1.2.3/"
	data := assets{
		base + "Dari-1.2.3-windows-arm64.zip":            winZip(t, "Dari.exe", "bin/dari.exe", "ignored"),
		base + "dari-gateway_1.2.3_windows_arm64.tar.gz": makeArchive(t, map[string]string{"dari-gateway.exe": "gateway"}),
		base + "dari_1.2.3_macOS_x86_64.tar.gz":          makeArchive(t, map[string]string{"dari": "cli"}),
	}
	body := "Dari update v1 1.2.3\n"
	for name, raw := range data {
		body += fmt.Sprintf("%x  %s\n", sha256.Sum256(raw), strings.TrimPrefix(name, base))
	}
	sign := func(s string) []byte {
		return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(s))) + "\n" + s)
	}
	data[feed] = sign(body)
	c := &Client{HTTPClient: &http.Client{Transport: data}}
	check := func(current string) (*Bundle, error) {
		return c.bundle(context.Background(), current, "1.2.2", "windows", "arm64", public)
	}
	b, err := check("1.2.2")
	if err != nil || b == nil || string(b.Tray) != "Dari.exe" || string(b.CLI) != "bin/dari.exe" || string(b.Gateway) != "gateway" {
		t.Fatalf("bundle=%v err=%v", b, err)
	}
	b, err = c.bundle(context.Background(), "v1.2.2", "", "darwin", "amd64", public)
	if err != nil || b == nil || string(b.CLI) != "cli" || b.Gateway != nil || b.Tray != nil {
		t.Fatalf("bundle=%v err=%v", b, err)
	}
	for _, installed := range []string{"1.2.3", "1.2.4"} {
		b, err := c.bundle(t.Context(), "1.2.2", installed, "windows", "arm64", public)
		if err != nil || b == nil || b.CLI == nil || b.Tray == nil || b.Gateway != nil {
			t.Fatalf("shared gateway %s blocked the app update or was replaced: %v", installed, err)
		}
	}
	for _, v := range []string{"1.2.3", "1.2.4"} {
		if b, err := check(v); err != nil || b != nil {
			t.Errorf("replayed %s: %v %v", v, b, err)
		}
	}
	for _, name := range []string{base + "Dari-1.2.3-windows-arm64.zip", base + "dari-gateway_1.2.3_windows_arm64.tar.gz", feed} {
		original := data[name]
		data[name] = append(bytes.Clone(original), 'x')
		if b, err := check("1.2.2"); err == nil || b != nil {
			t.Fatalf("accepted modified %s", name)
		}
		data[name] = original
	}
	for _, bad := range [][]byte{nil, []byte(body), sign("1.2.3\n"), sign("Dari update v1 1.2.3-rc1\n"), sign("Dari update v1 1.2.3\n")} {
		data[feed] = bad
		if b, err := check("1.2.2"); err == nil || b != nil {
			t.Fatal("accepted malformed or incomplete release")
		}
	}
}

func TestUpdateKeyMatchesSparkle(t *testing.T) {
	info, err := os.ReadFile("../../macos/Info.plist")
	if err != nil || !strings.Contains(string(info), "<string>"+updateKey+"</string>") {
		t.Fatal("release signing keys diverged", err)
	}
}

func TestRequireWindowsPair(t *testing.T) {
	for _, names := range [][]string{{"Dari.exe"}, {"Dari.exe", "../bin/dari.exe"}, {"Dari.exe", "bin/dari.exe", "bin/dari.exe"}} {
		if _, _, err := windowsBundle(winZip(t, names...)); err == nil {
			t.Fatal(names)
		}
	}
}

func TestReplacementRollback(t *testing.T) {
	for _, fail := range []string{"partial", "start", "none"} {
		t.Run(fail, func(t *testing.T) {
			dir := t.TempDir()
			var files []*Replacement
			for _, name := range []string{"dari", "gateway", "version"} {
				target := filepath.Join(dir, name)
				if err := os.WriteFile(target, []byte("old"), 0755); err != nil {
					t.Fatal(err)
				}
				r, err := Stage(target, []byte("new"))
				if err != nil {
					t.Fatal(err)
				}
				files = append(files, r)
				defer r.Cleanup()
			}
			if fail == "partial" {
				files[1].Cleanup()
			}
			err := ReplaceAll(files, func() error {
				if fail == "partial" {
					t.Fatal("started partial bundle")
				}
				if fail == "start" {
					return errors.New("unhealthy")
				}
				return nil
			})
			want := "old"
			if fail == "none" {
				want = "new"
			}
			if (fail == "none") != (err == nil) {
				t.Fatal(err)
			}
			for _, r := range files {
				b, err := os.ReadFile(r.target)
				if err != nil || string(b) != want {
					t.Fatalf("%s %q %v", r.target, b, err)
				}
			}
		})
	}
}

func TestUpdateEligibility(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell installer")
	}
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	for _, k := range []string{"CI", "DARI_CLI_VERSION", "DARI_DISABLE_UPDATE_CHECK", "DARI_NO_UPDATE_CHECK"} {
		t.Setenv(k, "")
	}
	exe := filepath.Join(t.TempDir(), "dari")
	if Eligible("1.0.0", exe) {
		t.Fatal("unmanaged")
	}
	if err := os.WriteFile(exe+".auto-update", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if !Eligible("v1.0.0", exe) || Eligible("dev", exe) || Eligible("1.2.3-beta", exe) {
		t.Fatal("release eligibility")
	}
	for _, k := range []string{"CI", "DARI_CLI_VERSION", "DARI_DISABLE_UPDATE_CHECK", "DARI_NO_UPDATE_CHECK"} {
		t.Setenv(k, "1")
		if Eligible("1.0.0", exe) {
			t.Fatal(k)
		}
		t.Setenv(k, "")
	}
	if err := SetAutomatic(false); err != nil || Eligible("1.0.0", exe) {
		t.Fatal("disable", err)
	}
	if err := SetAutomatic(true); err != nil || !Eligible("1.0.0", exe) {
		t.Fatal("enable", err)
	}
	unlock, err := BeginCheck()
	if err != nil || unlock == nil {
		t.Fatal(err)
	}
	unlock()
	if Due() {
		t.Fatal("fresh check")
	}
	if again, err := BeginCheck(); err != nil || again != nil {
		t.Fatal("duplicate check")
	}
	p, _ := autoPath("auto-update-check")
	recent := time.Now().Add(-59 * time.Minute)
	if err := os.Chtimes(p, recent, recent); err != nil || Due() {
		t.Fatal("check repeated within the hour", err)
	}
	if err := RequestCheck(); err != nil || !Due() {
		t.Fatal("manual update did not request a check", err)
	}
	if err := os.WriteFile(p, nil, 0600); err != nil {
		t.Fatal(err)
	}
	before := time.Now().Add(-time.Hour)
	if err := os.Chtimes(p, before, before); err != nil || !Due() {
		t.Fatal("stale check", err)
	}
}

// Exercise the actual release script when the Mac build has fetched Sparkle.
// Only a fresh throwaway signing key is used.
func TestReleaseFeedScript(t *testing.T) {
	root := "../.."
	if _, err := os.Stat(filepath.Join(root, "macos/.build/artifacts/sparkle/Sparkle/bin/sign_update")); err != nil {
		t.Skip("Sparkle not installed")
	}
	dir := t.TempDir()
	for _, name := range []string{"dari_1.2.3_checksums.txt", "windows.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("test  "+name+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("bash", "scripts/sign-update.sh", "v1.2.3", dir)
	cmd.Dir = root
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "SPARKLE_PRIVATE_KEY=" + base64.StdEncoding.EncodeToString(key.Seed())}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	feed, err := os.ReadFile(filepath.Join(dir, "dari-update.txt"))
	if err != nil {
		t.Fatal(err)
	}
	r, err := verifyFeed(feed, pub)
	if err != nil || r.version != "1.2.3" || string(r.checksums) != "test  dari_1.2.3_checksums.txt\ntest  windows.txt\n" {
		t.Fatalf("invalid feed %v %v", r, err)
	}
}

// On Windows the tray and the worker are both running from the files they
// are replacing. Keep two real executables open through the entire swap.
func TestReplaceRunningBundle(t *testing.T) {
	if os.Getenv("DARI_TEST_WAIT_FOR_SWAP") == "1" {
		fmt.Println("ready")
		_, _ = io.Copy(io.Discard, os.Stdin)
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	var files []*Replacement
	for _, name := range []string{"bin/dari.exe", "Dari.exe"} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(path, "-test.run=^TestReplaceRunningBundle$")
		cmd.Env = append(os.Environ(), "DARI_TEST_WAIT_FOR_SWAP=1")
		ready, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		pipe, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() {
			pipe.Close()
			if err := cmd.Wait(); err != nil {
				t.Error(err)
			}
		}()
		// Start returns while Windows can still have the binary open for
		// loading. Exercise the swap only once each child is running.
		if line, err := bufio.NewReader(ready).ReadString('\n'); err != nil || strings.TrimSpace(line) != "ready" {
			t.Fatalf("waiting for %s to start: %q, %v", name, line, err)
		}
		next, err := Stage(path, []byte("new"))
		if err != nil {
			t.Fatal(err)
		}
		defer next.Cleanup()
		files = append(files, next)
	}
	if err := ReplaceAll(files, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if b, err := os.ReadFile(file.target); err != nil || string(b) != "new" {
			t.Fatal("failed to replace", file.target, err)
		}
	}
}
