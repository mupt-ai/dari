package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/inference"
)

func testLocalModel(t *testing.T) (inference.Model, localPlan) {
	t.Helper()
	model, err := localModel("inkling-2-mini")
	if err != nil {
		t.Fatal(err)
	}
	return model, localPlan{chip: "Apple M4 Pro", memory: 48 << 30, setting: inference.Setting{ContextWindow: 65536, Weights: "4bit"}}
}

func TestDownloadedReadsTheEngineProgressFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "progress")
	if localDownloaded(path) != 0 {
		t.Fatal("a missing file is no progress")
	}
	os.WriteFile(path, []byte("1234567\n"), 0600)
	if got := localDownloaded(path); got != 1234567 {
		t.Fatalf("got %d", got)
	}
}

func TestDownloadPageShowsProgressOnlyOnceBytesArrive(t *testing.T) {
	model, plan := testLocalModel(t)
	total := int64(model.DownloadGB * 1e9)
	waiting := strings.Join(downloadLines(model, plan, 0, total, time.Time{}, 0), "\n")
	if !strings.Contains(waiting, "Getting the engine ready") || strings.Contains(waiting, "░") {
		t.Fatalf("before the first byte:\n%s", waiting)
	}
	half := strings.Join(downloadLines(model, plan, total/2, total, time.Now(), 0), "\n")
	if !strings.Contains(half, "9.8 of 19.5 GB · 50%") {
		t.Fatalf("halfway:\n%s", half)
	}
}

func TestSettingsPageMarksWhatDiffersFromTheSuggestion(t *testing.T) {
	model, plan := testLocalModel(t)
	page := func(window, weights int) string {
		return stripAgentANSI(strings.Join(localSettingsLines(model, plan, plan.setting, window, weights, 0), "\n"))
	}
	if p := page(indexOf(localWindows, 65536), 0); strings.Count(p, "Suggested") != 2 || !strings.Contains(p, "64K Tokens · 4-Bit") {
		t.Fatalf("the suggestion:\n%s", p)
	}
	if p := page(indexOf(localWindows, 131072), 1); !strings.Contains(p, "More than we tested") || !strings.Contains(p, "about 3 GB more memory") {
		t.Fatalf("a bigger choice:\n%s", p)
	}
	if p := page(indexOf(localWindows, 16384), 0); strings.Contains(p, "More than we tested") {
		t.Fatalf("a smaller window needs no warning:\n%s", p)
	}
}
