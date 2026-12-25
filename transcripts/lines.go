package transcripts

import (
	"bufio"
	"encoding/json"
	"errors"
	"hash/fnv"
	"io"
	"io/fs"
	"os"
	"strings"
	"time"
)

// lines is a file with a JSON record on each line. A row's pos is its offset.
type lines struct{ path string }

func (l lines) rows(pos int64, visit func(row) bool) error {
	file, err := os.Open(l.path)
	if err != nil {
		return err
	}
	defer file.Close()
	// Starting a byte early finds the line that begins at pos itself.
	if _, err := file.Seek(max(0, pos-1), io.SeekStart); err != nil {
		return err
	}
	// Lines run to megabytes, past a bufio.Scanner's limit.
	reader := bufio.NewReaderSize(file, 1<<18)
	if pos > 0 {
		skipped, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		pos += int64(len(skipped)) - 1
	}
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if len(line) == 0 {
			return nil
		}
		next := pos + int64(len(line))
		if !visit(row{pos: pos, next: next, data: line, key: hash(line), open: err != nil}) || err != nil {
			return nil
		}
		pos = next
	}
}

// hash is the same for the same record on every run.
func hash[T string | []byte](record T) uint64 {
	h := fnv.New64a()
	h.Write([]byte(record))
	return h.Sum64()
}

func (l lines) end() (int64, error) {
	info, err := os.Stat(l.path)
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

func (l lines) stamp() (stamp, error) { return fileStamp(l.path) }

func (l lines) span() int64 { return 256 << 10 }

// A stamp is the sizes and times of a transcript's files. A database's newest
// rows are in the -wal file beside it.
type stamp struct {
	size, walSize int64
	at, walAt     time.Time
}

func fileStamp(path string) (stamp, error) {
	info, err := os.Stat(path)
	if err != nil {
		return stamp{}, err
	}
	s := stamp{size: info.Size(), at: info.ModTime()}
	if info, err := os.Stat(path + "-wal"); err == nil {
		s.walSize, s.walAt = info.Size(), info.ModTime()
	} else if !errors.Is(err, fs.ErrNotExist) {
		return stamp{}, err
	}
	return s, nil
}

// settled reports that the files are old enough for any further write to
// change the stamp: a file's time is only so fine.
func (s stamp) settled() bool {
	const grain = time.Second
	return time.Since(s.at) > grain && time.Since(s.walAt) > grain
}

// contentText joins the text of content that is a string or a list of parts,
// with a placeholder for an image.
func contentText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	var texts []string
	for _, part := range parts {
		switch {
		case part.Text != "":
			texts = append(texts, part.Text)
		case strings.Contains(part.Type, "image"):
			texts = append(texts, "[image]")
		}
	}
	return strings.Join(texts, "\n")
}

// quoted is free text as JSON.
func quoted(text string) json.RawMessage {
	data, _ := json.Marshal(text)
	return data
}

// jsonInput is arguments a transcript keeps as text: the JSON object or list
// they hold, or else the text.
func jsonInput(text string) json.RawMessage {
	if trimmed := strings.TrimSpace(text); trimmed != "" && (trimmed[0] == '{' || trimmed[0] == '[') && json.Valid([]byte(text)) {
		return json.RawMessage(text)
	}
	return quoted(text)
}

func firstTime(times ...time.Time) time.Time {
	for _, t := range times {
		if !t.IsZero() {
			return t
		}
	}
	return time.Time{}
}

// millis reads an epoch-milliseconds time; zero when absent.
func millis(ms int64) time.Time {
	if ms == 0 {
		return time.Time{}
	}
	return time.UnixMilli(ms).UTC()
}

// routed reports a model response Dari served.
func routed(provider, model string) bool {
	return provider == "dari" || strings.HasPrefix(provider, "dari-") || strings.HasPrefix(model, "dari/")
}
