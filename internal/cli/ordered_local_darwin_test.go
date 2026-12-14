package cli

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
)

func TestFallbackPicker(t *testing.T) {
	if _, memory, ok := thisMac(); !ok || memory < 36<<30 {
		t.Skip("needs Mac supporting both models")
	}
	fakeFallbackEngine(t)
	agent, _ := agentNamed("openclaw")
	for _, cancel := range []bool{false, true} {
		master, slave, err := pty.Open()
		if err != nil {
			t.Fatal(err)
		}
		defer master.Close()
		defer slave.Close()
		if err := pty.Setsize(slave, &pty.Winsize{Rows: 36, Cols: 110}); err != nil {
			t.Fatal(err)
		}
		timer := time.AfterFunc(5*time.Second, func() { master.Close() })
		defer timer.Stop()
		done := make(chan string, 1)
		go func() {
			defer io.Copy(io.Discard, master)
			var screen strings.Builder
			buf := make([]byte, 4096)
			for {
				n, err := master.Read(buf)
				if err != nil {
					done <- screen.String()
					return
				}
				screen.Write(buf[:n])
				s := screen.String()
				if strings.Contains(s, "inkling-2-mini") && strings.Contains(s, "qwen4-35b-a3b") {
					if !cancel {
						io.WriteString(master, "2")
						done <- s
						return
					}
					io.WriteString(master, "1")
					screen.Reset()
				} else if strings.Contains(s, "Install Missing Files") {
					io.WriteString(master, "2")
					done <- s
					return
				}
			}
		}()
		got, err := setupFallback(context.Background(), slave, slave, agent, "", nil)
		screen := <-done
		timer.Stop()
		if cancel {
			if !errors.Is(err, errAgentChoiceCanceled) {
				t.Fatalf("cancel: %v %s", err, screen)
			}
		} else if err != nil || got.Model != "qwen4-35b-a3b" {
			t.Fatalf("choose: %v %v %s", got, err, screen)
		}
		if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), "unexpected")); !os.IsNotExist(err) {
			t.Fatal("unexpected download")
		}
	}
}
