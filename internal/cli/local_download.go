package cli

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/inference"
)

// pullLocalModel downloads a model on the picker's own screen, so choosing it
// never drops the user into a wall of installer output. Progress is the size
// of what the engine's downloader reports in a file: counting the cache's
// files does not work, since Hugging Face's xet downloads write them last.
func pullLocalModel(ctx context.Context, in io.Reader, stderr io.Writer, model inference.Model, plan localPlan) error {
	session, err := startAgentTUISession(in, stderr)
	if err != nil {
		return err
	}
	defer session.Close()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	progress := filepath.Join(os.TempDir(), fmt.Sprintf("dari-pull-%d", os.Getpid()))
	os.Setenv("DARI_PULL_PROGRESS", progress)
	defer func() { os.Unsetenv("DARI_PULL_PROGRESS"); os.Remove(progress) }()
	var log bytes.Buffer
	done := make(chan error, 1)
	go func() { done <- runInference(ctx, cliVersion, nil, &log, &log, "pull", model.Name) }()

	total := int64(model.DownloadGB * 1e9)
	var first time.Time
	for frame := 0; ; frame++ {
		have := localDownloaded(progress)
		if have > 0 && first.IsZero() {
			first = time.Now()
		}
		session.render(withHint(downloadLines(model, plan, have, total, first, frame), agentHintLine("esc cancel")))
		if inputReady(session.file, 250*time.Millisecond) {
			buf := make([]byte, 256)
			n, _ := session.file.Read(buf)
			for _, key := range parseAgentPickerKeys(buf[:n]) {
				if key == "esc" || key == "quit" {
					cancel()
					<-done
					return errAgentChoiceCanceled
				}
			}
		}
		select {
		case err := <-done:
			if err != nil {
				tail := strings.TrimSpace(log.String())
				tail = tail[max(0, len(tail)-600):]
				return fmt.Errorf("download %s: %w\n%s", model.Name, err, tail)
			}
			return nil
		default:
		}
	}
}

func downloadLines(model inference.Model, plan localPlan, have, total int64, first time.Time, frame int) []string {
	lines := []string{agentPromptLine("Downloading " + strings.TrimPrefix(model.Repository, "thinkingmachines/")), ""}
	lines = append(lines, agentDetailLines([]string{plan.describe(), "Downloads once; later launches start from your disk."})...)
	if plan.setting.Warning != "" {
		lines = append(lines, "", "  "+ansiCoral+plan.setting.Warning+ansiReset)
	}
	lines = append(lines, "")
	if have == 0 {
		return append(lines, "  "+ansiCoral+agentSpinnerFrames[frame%len(agentSpinnerFrames)]+ansiReset+" "+ansiGray+"Getting the engine ready…"+ansiReset)
	}
	const width = 36
	frac := min(1, float64(have)/float64(total))
	filled := int(frac * width)
	status := fmt.Sprintf("%.1f of %.1f GB · %d%%", float64(have)/1e9, float64(total)/1e9, int(frac*100))
	if elapsed := time.Since(first).Seconds(); elapsed >= 5 && have < total {
		left := time.Duration(float64(total-have) / (float64(have) / elapsed) * float64(time.Second))
		status += " · " + remaining(left)
	}
	return append(lines, "  "+ansiCoral+strings.Repeat("█", filled)+ansiReset+ansiGray+strings.Repeat("░", width-filled)+ansiReset+"  "+status)
}

func remaining(d time.Duration) string {
	if d < 90*time.Second {
		return "about a minute left"
	}
	return fmt.Sprintf("about %d min left", int(d.Minutes()+0.5))
}

// localDownloaded is the byte count the downloader last wrote to the file.
func localDownloaded(path string) int64 {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, _ := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	return n
}
