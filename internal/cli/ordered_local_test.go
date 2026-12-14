package cli

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestFallbackCacheNeedsRuntime(t *testing.T) {
	t.Setenv("HF_HUB_CACHE", t.TempDir())
	m, err := localModel("qwen4-35b-a3b")
	if err != nil {
		t.Fatal(err)
	}
	dir, _ := localModelDir(m)
	if err := os.MkdirAll(filepath.Join(dir, "snapshots", m.Revision), 0700); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := listWithoutRuntime(&out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), m.Name+"   cache found; matching runtime required") || !strings.Contains(out.String(), "inkling-2-mini  model and runtime not installed") {
		t.Fatal(out.String())
	}
	if strings.Contains(fallbackStatus(m, nil), "ready") {
		t.Fatal("snapshot metadata is not proof of installation")
	}
}

func fakeFallbackEngine(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture")
	}
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("DARI_INFERENCE_SOURCE", dir)
	if err := os.WriteFile(filepath.Join(dir, "dari-inference"), []byte(`#!/bin/sh
case "$1" in
list) echo "NAME STATUS"; echo "inkling-2-mini ${INKLING_STATUS:-not installed}"; echo 'qwen4-35b-a3b installed' ;;
*) touch "$HOME/unexpected"; exit 1 ;;
esac
`), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("INKLING_STATUS", "not installed")
}

func TestFallbackInventory(t *testing.T) {
	fakeFallbackEngine(t)
	ready, err := fallbackInventory(context.Background(), io.Discard)
	if err != nil || len(ready) != 2 || !ready["qwen4-35b-a3b"] || ready["inkling-2-mini"] {
		t.Fatal(ready, err)
	}
}

func TestFallbackScript(t *testing.T) {
	if _, memory, ok := thisMac(); !ok || memory < 36<<30 {
		t.Skip("needs Mac supporting both models")
	}
	fakeFallbackEngine(t)
	agent, _ := agentNamed("openclaw")
	previous := &orderedLocal{Model: "qwen4-35b-a3b"}
	run := func(name string) (*orderedLocal, error) {
		return setupFallback(context.Background(), strings.NewReader(""), io.Discard, agent, name, previous)
	}
	if got, err := run(""); err != nil || got.Model != previous.Model || got.Image {
		t.Fatal(got, err)
	}
	if _, err := run("inkling-2-mini"); err == nil || !strings.Contains(err.Error(), "dari local pull inkling-2-mini") {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), "unexpected")); !os.IsNotExist(err) {
		t.Fatal("unexpected download")
	}
	t.Setenv("INKLING_STATUS", "installed")
	if got, err := run("inkling-2-mini"); err != nil || !got.Image || got.Model != "inkling-2-mini" {
		t.Fatal(got, err)
	}
	agent.LocalContextWindow = 1 << 25
	if _, err := run(""); err == nil || !strings.Contains(err.Error(), "increase the local context") {
		t.Fatal(err)
	}
}
