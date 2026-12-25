package transcripts

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// A File is where a transcript is.
type File struct {
	Harness Harness
	// Path is the transcript's file, or OpenCode's database.
	Path string
	// Session is which of the sessions in OpenCode's database it is.
	Session string
	// Modified is when it last changed. Open does not need it.
	Modified time.Time
}

// Root is where a harness keeps its transcripts on this computer, as the
// harness's own environment variables move it. It is what List takes.
func Root(harness Harness) (string, error) {
	var variable, fallback, under string
	switch harness {
	case Claude:
		variable, fallback, under = "CLAUDE_CONFIG_DIR", ".claude", "projects"
	case Codex:
		variable, fallback, under = "CODEX_HOME", ".codex", "sessions"
	case Antigravity:
		fallback, under = ".gemini/antigravity-cli", "conversations"
	case OpenCode:
		variable, fallback, under = "XDG_DATA_HOME", ".local/share", "opencode/opencode.db"
	case Pi:
		variable, fallback, under = "PI_CODING_AGENT_DIR", ".pi/agent", "sessions"
	default:
		return "", fmt.Errorf("no transcript reader for %q", harness)
	}
	dir := strings.TrimSpace(os.Getenv(variable))
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("find home directory: %w", err)
		}
		dir = filepath.Join(home, filepath.FromSlash(fallback))
	}
	return filepath.Join(dir, filepath.FromSlash(under)), nil
}

// Subagents finds the transcripts of a Claude Code session's subagents and
// workflow agents, given the session's own. Other harnesses keep theirs among
// the sessions, where Thread.Parent tells them apart.
func Subagents(session File) ([]File, error) {
	if session.Harness != Claude {
		return nil, nil
	}
	files, err := List(Claude, filepath.Join(strings.TrimSuffix(session.Path, ".jsonl"), "subagents"), Options{})
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return files, err
}

// LineNumbers says which line of a JSONL transcript each of the events with
// these Seqs is on, counting from 1.
func LineNumbers(path string, seqs []int64) (map[int64]int, error) {
	seqs = slices.Sorted(slices.Values(seqs))
	numbers := make(map[int64]int, len(seqs))
	number := 0
	err := lines{path}.rows(0, func(at row) bool {
		number++
		for len(seqs) > 0 && seqs[0] < at.next {
			numbers[seqs[0]], seqs = number, seqs[1:]
		}
		return len(seqs) > 0
	})
	return numbers, err
}

// List finds a harness's transcripts, subagents' included, without reading
// them. Root is the folder it keeps them in, which Root gives, usually:
//
//	Claude       ~/.claude/projects
//	Codex        ~/.codex/sessions
//	Antigravity  ~/.gemini/antigravity-cli/conversations
//	Pi           ~/.pi/agent/sessions
//	OpenCode     ~/.local/share/opencode/opencode.db, its database
//
// It does not follow links, so resolve root first if it may be one. It leaves
// out the rollouts Codex has compressed, which end in .zst.
func List(harness Harness, root string, options Options) ([]File, error) {
	if harness == OpenCode {
		return listOpenCode(root, options)
	}
	pattern := "*.jsonl"
	switch harness {
	case Codex:
		pattern = "rollout-*.jsonl"
	case Antigravity:
		pattern = "*.db"
	}
	var files []File
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		if matched, _ := filepath.Match(pattern, entry.Name()); !matched {
			return nil
		}
		// A workflow's journal sits among its agents' transcripts.
		if harness == Claude && entry.Name() == "journal.jsonl" {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		files = append(files, File{Harness: harness, Path: path, Modified: info.ModTime()})
		return nil
	})
	return files, err
}

func listOpenCode(path string, options Options) ([]File, error) {
	query := options.SQLite
	if query == nil {
		query = SQLiteCommand
	}
	rows, err := query(path, "select json_array(session_id, max(time_updated)) from session_message group by session_id order by session_id")
	if err != nil {
		return nil, err
	}
	files := make([]File, len(rows))
	for i, text := range rows {
		var updated int64
		files[i] = File{Harness: OpenCode, Path: path}
		if err := json.Unmarshal([]byte(text), &[]any{&files[i].Session, &updated}); err != nil {
			return nil, err
		}
		files[i].Modified = millis(updated)
	}
	return files, nil
}
