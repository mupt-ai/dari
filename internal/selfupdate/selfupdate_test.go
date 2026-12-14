package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestNewClientDoesNotSetHTTPClientTimeout(t *testing.T) {
	client := NewClient("v1.2.3")
	if client.HTTPClient == nil {
		t.Fatal("HTTPClient is nil")
	}
	if client.HTTPClient.Timeout != 0 {
		t.Fatalf("HTTPClient.Timeout = %v, want no client-wide timeout", client.HTTPClient.Timeout)
	}
}

func TestCompareVersions(t *testing.T) {
	tests := []struct {
		a, b string
		want int
	}{
		{"v1.2.3", "1.2.2", 1},
		{"1.2.3", "v1.2.3", 0},
		{"1.10.0", "1.9.9", 1},
		{"1.2.3", "1.2.4", -1},
		{"1.2.3", "1.2.3-beta.1", 1},
		{"1.2.3-beta.2", "1.2.3-beta.1", 1},
	}
	for _, tt := range tests {
		got := CompareVersions(tt.a, tt.b)
		if (got > 0) != (tt.want > 0) || (got < 0) != (tt.want < 0) {
			t.Errorf("CompareVersions(%q, %q) = %d, want sign %d", tt.a, tt.b, got, tt.want)
		}
	}
}

func TestReleaseAssetForPlatform(t *testing.T) {
	rel := Release{Assets: []Asset{
		{Name: "dari_1.2.3_linux_x86_64.tar.gz", URL: "linux-amd64"},
		{Name: "dari_1.2.3_macOS_arm64.tar.gz", URL: "darwin-arm64"},
		{Name: "dari_1.2.3_checksums.txt", URL: "checksums"},
	}}
	asset, err := rel.AssetForPlatform("darwin", "arm64")
	if err != nil {
		t.Fatalf("AssetForPlatform: %v", err)
	}
	if asset.URL != "darwin-arm64" {
		t.Fatalf("asset URL = %q", asset.URL)
	}
}

// The gateway's archive is found by its project name on Windows too, where
// the file inside it is dari-gateway.exe.
func TestArchiveForGatewayOnWindows(t *testing.T) {
	release := Release{Assets: []Asset{
		{Name: "dari_1.2.3_windows_x86_64.tar.gz"},
		{Name: "dari-gateway_1.2.3_windows_x86_64.tar.gz"},
		{Name: "dari-gateway_1.2.3_windows_arm64.tar.gz"},
	}}
	asset, err := release.archiveFor("dari-gateway", "windows", "amd64")
	if err != nil || asset.Name != "dari-gateway_1.2.3_windows_x86_64.tar.gz" {
		t.Fatalf("archiveFor = %q, %v", asset.Name, err)
	}
	if _, err := release.archiveFor("dari-gateway.exe", "windows", "amd64"); err == nil {
		t.Fatal("an archive was found by the .exe file name")
	}
}

func TestChecksumForAsset(t *testing.T) {
	raw := []byte("abc123  dari_1.2.3_macOS_arm64.tar.gz\nffff  other.txt\n")
	got, ok := checksumForAsset(raw, "dari_1.2.3_macOS_arm64.tar.gz")
	if !ok || got != "abc123" {
		t.Fatalf("checksumForAsset = %q, %v", got, ok)
	}
}

func TestInstallPinnedVerifiesArchiveBeforeReplacingTool(t *testing.T) {
	archive := makeArchive(t, map[string]string{"release/uv": "verified"})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(archive) }))
	defer server.Close()
	target := filepath.Join(t.TempDir(), "bin", "uv")
	client := NewClient("v1.0.0")
	if err := client.InstallPinned(t.Context(), server.URL, fmt.Sprintf("%x", sha256.Sum256(nil)), target); err == nil {
		t.Fatal("accepted untrusted archive")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("unexpected target after mismatch: %v", err)
	}
	if err := client.InstallPinned(t.Context(), server.URL, fmt.Sprintf("%x", sha256.Sum256(archive)), target); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "verified" {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestExtractDariBinary(t *testing.T) {
	archive := makeArchive(t, map[string]string{
		"README.md": "docs",
		"dari":      "binary contents",
	})
	got, mode, err := extractBinary(archive, "dari")
	if err != nil {
		t.Fatalf("extractBinary: %v", err)
	}
	if string(got) != "binary contents" {
		t.Fatalf("binary = %q", got)
	}
	if mode&0o111 == 0 {
		t.Fatalf("mode is not executable: %v", mode)
	}
}

func makeArchive(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range files {
		mode := int64(0o644)
		if name == "dari" {
			mode = 0o755
		}
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: int64(len(body))}); err != nil {
			t.Fatalf("WriteHeader: %v", err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatalf("Write: %v", err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar close: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

// One release carries the CLI's and the gateway's archives. Each archive is
// checked against its project's checksum file, or the release's only one.
func TestChecksumAssetMatchesArchiveProject(t *testing.T) {
	combined := Release{Assets: []Asset{
		{Name: "dari-gateway_1.2.3_macOS_arm64.tar.gz", URL: "archive"},
		{Name: "dari_1.2.3_checksums.txt", URL: "all-sums"},
	}}
	if got, ok := combined.checksumAsset("dari-gateway_1.2.3_macOS_arm64.tar.gz"); !ok || got.URL != "all-sums" {
		t.Errorf("gateway archive in a combined release = %q, %v; want the shared checksum file", got.URL, ok)
	}

	rel := Release{Assets: []Asset{
		{Name: "dari-gateway_1.2.3_checksums.txt", URL: "gateway-sums"},
		{Name: "dari_1.2.3_checksums.txt", URL: "cli-sums"},
	}}
	for archive, want := range map[string]string{
		"dari_1.2.3_macOS_arm64.tar.gz":         "cli-sums",
		"dari-gateway_1.2.3_macOS_arm64.tar.gz": "gateway-sums",
	} {
		got, ok := rel.checksumAsset(archive)
		if !ok || got.URL != want {
			t.Errorf("checksumAsset(%s) = %q, %v; want %q", archive, got.URL, ok, want)
		}
	}
}
