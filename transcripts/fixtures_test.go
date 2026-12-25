package transcripts

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The transcripts in testdata are made up: each has the shape of what its
// harness writes, and none of it is from a real session.

// sqlite runs statements on a database, making it if needed.
func sqlite(t testing.TB, path, statements string) {
	t.Helper()
	command, err := exec.LookPath("sqlite3")
	if err != nil {
		if os.Getenv("CI") != "" {
			t.Fatal("CI needs the sqlite3 command")
		}
		t.Skip("needs the sqlite3 command")
	}
	cmd := exec.Command(command, "-bail", path)
	cmd.Stdin = strings.NewReader(statements)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3: %v: %s", err, output)
	}
}

func openCodeDB(t testing.TB) string {
	t.Helper()
	statements, err := os.ReadFile(filepath.Join("testdata", "opencode.sql"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "opencode.db")
	sqlite(t, path, string(statements))
	return path
}

func agyDB(t testing.TB) string {
	t.Helper()
	statements, err := os.ReadFile(filepath.Join("testdata", "antigravity.sql"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "conv-1.db")
	sqlite(t, path, string(statements))
	return path
}
