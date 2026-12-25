package transcripts

import (
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite the expected events in testdata/events")

// describe is an event on one line, with everything but its Seq.
func describe(event Event) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s %s", event.Time.Format("15:04:05"), event.Kind)
	if event.Class != Main {
		fmt.Fprintf(&b, " class=%s", event.Class)
	}
	field := func(name, value string) {
		if value != "" {
			fmt.Fprintf(&b, " %s=%s", name, value)
		}
	}
	field("from", string(event.From))
	field("role", event.Role)
	field("agent", event.Agent)
	field("response", event.Response)
	field("call", event.Call)
	field("tool", event.Tool)
	field("namespace", event.Namespace)
	field("tool_kind", event.ToolKind)
	field("input", string(event.Input))
	field("trigger", event.Trigger)
	field("status", string(event.Status))
	for _, mark := range []struct {
		name string
		set  bool
	}{{"queued", event.Queued}, {"summary", event.Summary}, {"hidden", event.Hidden}, {"failed", event.Failed}, {"running", event.Running}} {
		if mark.set {
			b.WriteString(" " + mark.name)
		}
	}
	if event.Text != "" {
		fmt.Fprintf(&b, " text=%q", event.Text)
	}
	if event.Error != "" {
		fmt.Fprintf(&b, " error=%q", event.Error)
	}
	if u := event.Usage; u != nil {
		fmt.Fprintf(&b, " id=%s model=%s provider=%s routed=%t started=%s stop=%s in=%d out=%d read=%d write=%d reasoning=%d", u.ID, u.Model, u.Provider, u.Routed,
			u.Started.Format("15:04:05"), u.Stop, u.InputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, u.ReasoningTokens)
	}
	for _, item := range event.Context {
		b.WriteString("\n    " + describe(item))
	}
	return b.String()
}

func TestEvents(t *testing.T) {
	claude := filepath.Join("testdata", "claude", "sess-1")
	for name, file := range map[string]func(testing.TB) File{
		"claude":          at(Claude, claude+".jsonl"),
		"claude-subagent": at(Claude, filepath.Join(claude, "subagents", "agent-a1.jsonl")),
		"claude-workflow": at(Claude, filepath.Join(claude, "subagents", "workflows", "wf_1", "agent-b1.jsonl")),
		"codex":           at(Codex, filepath.Join("testdata", "codex", "rollout-main.jsonl")),
		"codex-subagent":  at(Codex, filepath.Join("testdata", "codex", "rollout-child.jsonl")),
		"codex-mixed":     at(Codex, filepath.Join("testdata", "codex", "rollout-mixed.jsonl")),
		"pi":              at(Pi, filepath.Join("testdata", "pi", "2026-03-02_sess-pi.jsonl")),
		"antigravity":     func(t testing.TB) File { return File{Harness: Antigravity, Path: agyDB(t)} },
		"opencode":        func(t testing.TB) File { return File{Harness: OpenCode, Path: openCodeDB(t), Session: "ses_1"} },
		"opencode-child":  func(t testing.TB) File { return File{Harness: OpenCode, Path: openCodeDB(t), Session: "ses_2"} },
	} {
		t.Run(name, func(t *testing.T) {
			file := file(t)
			thread := open(t, file, Options{}).Thread()
			got := fmt.Sprintf("thread id=%s session=%s parent=%s class=%s type=%s title=%q dir=%s\n",
				thread.ID, thread.Session, thread.Parent, thread.Class, thread.AgentType, thread.Title, thread.Dir)
			for _, event := range checkEveryWayToRead(t, file, Options{}, 3, 1000) {
				got += describe(event) + "\n"
			}
			golden := filepath.Join("testdata", "events", name+".txt")
			if *update {
				if err := os.MkdirAll(filepath.Dir(golden), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(golden, []byte(got), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(golden)
			if err != nil {
				t.Fatal(err)
			}
			if got != string(want) {
				t.Errorf("events are\n%s\nwant\n%s", got, want)
			}
		})
	}
}

func at(harness Harness, path string) func(testing.TB) File {
	return func(testing.TB) File { return File{Harness: harness, Path: path} }
}

func TestList(t *testing.T) {
	for harness, want := range map[Harness][]string{
		Claude: {"agent-a1.jsonl", "agent-b1.jsonl", "sess-1.jsonl"},
		Codex:  {"rollout-child.jsonl", "rollout-main.jsonl", "rollout-mixed.jsonl"},
	} {
		files, err := List(harness, filepath.Join("testdata", string(harness)), Options{})
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, file := range files {
			if file.Harness != harness || file.Modified.IsZero() {
				t.Errorf("file = %+v", file)
			}
			got = append(got, filepath.Base(file.Path))
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s transcripts = %v, want %v", harness, got, want)
		}
	}
	files, err := List(OpenCode, openCodeDB(t), Options{})
	if err != nil || len(files) != 2 || files[0].Session != "ses_1" || files[1].Session != "ses_2" || files[0].Modified.IsZero() {
		t.Errorf("OpenCode sessions = %+v, %v", files, err)
	}
}

// writer changes a transcript the way its harness does, a step at a time.
type writer struct {
	t    *testing.T
	path string
}

func newWriter(t *testing.T) writer {
	return writer{t, filepath.Join(t.TempDir(), "sess.jsonl")}
}

func (w writer) write(text string) {
	w.t.Helper()
	if err := os.WriteFile(w.path, []byte(text), 0o600); err != nil {
		w.t.Fatal(err)
	}
}

func (w writer) append(text string) {
	w.t.Helper()
	file, err := os.OpenFile(w.path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		w.t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString(text); err != nil {
		w.t.Fatal(err)
	}
}

func prompt(text string) string {
	return fmt.Sprintf(`{"type":"user","sessionId":"s","timestamp":"2026-03-02T01:00:00Z","message":{"role":"user","content":%q}}`+"\n", text)
}

func texts(events []Event) string {
	var all []string
	for _, event := range events {
		if event.Kind == KindMessage {
			all = append(all, event.Text)
		}
	}
	return strings.Join(all, ",")
}

func TestLinesAreReadOnceWhole(t *testing.T) {
	w := newWriter(t)
	w.write("")
	r := open(t, File{Harness: Claude, Path: w.path}, Options{})
	if got := readAll(t, r); len(got) != 0 {
		t.Fatalf("an empty transcript has %v", got)
	}
	w.append(prompt("one"))
	if got := texts(readAll(t, r)); got != "one" {
		t.Fatalf("events = %q", got)
	}
	if r.Thread().ID != "s" {
		t.Errorf("thread = %+v, want the session the first line named", r.Thread())
	}

	// Half a line is nothing yet, and neither is one that only lacks its end.
	line := prompt(strings.Repeat("two", 1<<20))
	w.append(line[:100])
	if got := readAll(t, r); len(got) != 0 {
		t.Fatalf("half a line has %d events", len(got))
	}
	w.append(line[100 : len(line)-1])
	if got := readAll(t, r); len(got) != 0 {
		t.Fatalf("a line with no end has %d events", len(got))
	}
	unfinished, err := r.Unfinished()
	if err != nil || len(texts(unfinished)) != 3<<20 {
		t.Errorf("unfinished = %d events, %v", len(unfinished), err)
	}
	w.append("\n{broken\n" + prompt("three"))
	if got := texts(readAll(t, r)); got != strings.Repeat("two", 1<<20)+",three" {
		t.Errorf("events after it ended = %d bytes", len(got))
	}
}

// growing adds to a transcript just after it is first read.
type growing struct {
	source
	grow func()
}

func (g *growing) rows(pos int64, visit func(row) bool) error {
	err := g.source.rows(pos, visit)
	if g.grow != nil {
		g.grow()
		g.grow = nil
	}
	return err
}

// The first line of a session says whose it is, and can come at any moment.
func TestFirstLineIsNotLost(t *testing.T) {
	for name, read := range map[string]func(*Reader) string{
		"next": func(r *Reader) string { return texts(append(readAll(t, r), readAll(t, r)...)) },
		"tail": func(r *Reader) string {
			page, err := r.Tail(10)
			if err != nil {
				t.Fatal(err)
			}
			return texts(append(page, readAll(t, r)...))
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWriter(t)
			w.write(`{"type":"mode"}` + "\n")
			r := open(t, File{Harness: Claude, Path: w.path}, Options{})
			r.src = &growing{r.src, func() { w.append(prompt("one")) }}
			if got := read(r); got != "one" {
				t.Errorf("events = %q, want one", got)
			}
		})
	}
}

func TestResumeAfterRewrite(t *testing.T) {
	for name, test := range map[string]struct {
		rewritten string
		want      string
		err       error
	}{
		"added to":               {prompt("one") + prompt("two") + prompt("three"), "three", nil},
		"last line taken back":   {prompt("one") + prompt("three"), "three", nil},
		"earlier line changed":   {prompt("a longer one") + prompt("two") + prompt("three"), "three", nil},
		"earlier line taken":     {prompt("two") + prompt("three"), "three", nil},
		"replaced":               {prompt("four") + prompt("five"), "", ErrRewritten},
		"cut short and refilled": {"", "", ErrRewritten},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWriter(t)
			w.write(prompt("one") + prompt("two"))
			file := File{Harness: Claude, Path: w.path}
			live := open(t, file, Options{})
			if got := texts(readAll(t, live)); got != "one,two" {
				t.Fatalf("events = %q", got)
			}
			saved := live.Position()
			w.write(test.rewritten)

			restarted := open(t, file, Options{})
			err := restarted.Resume(saved)
			if !errors.Is(err, test.err) {
				t.Fatalf("resume = %v, want %v", err, test.err)
			}
			if err == nil {
				if got := texts(readAll(t, restarted)); got != test.want {
					t.Errorf("a restarted reader goes on with %q, want %q", got, test.want)
				}
			}
			if test.err != nil {
				if _, err := live.Next(); !errors.Is(err, test.err) {
					t.Errorf("a live reader's error = %v, want %v", err, test.err)
				}
			} else if got := texts(readAll(t, live)); got != test.want {
				t.Errorf("a live reader goes on with %q, want %q", got, test.want)
			}
		})
	}
}

func TestResumeWithinALine(t *testing.T) {
	file := File{Harness: Pi, Path: filepath.Join("testdata", "pi", "2026-03-02_sess-pi.jsonl")}
	r := open(t, file, Options{})
	want := readAll(t, open(t, file, Options{}))
	if err := r.Resume(want[3].Position()); err != nil {
		t.Fatal(err)
	}
	diffEvents(t, "resuming", readAll(t, r), want[4:])
	for _, p := range []Position{"9999999", "a place"} {
		if err := r.Resume(p); err == nil {
			t.Errorf("Resume(%q) worked", p)
		}
	}
}

// A step waits for a person, then finishes, and its run ends a moment later.
func TestAntigravityLive(t *testing.T) {
	path := agyDB(t)
	file := File{Harness: Antigravity, Path: path}
	r := open(t, file, Options{})
	events := readAll(t, r)
	if last := events[len(events)-1]; last.Status != Blocked {
		t.Fatalf("last event = %s, want blocked", describe(last))
	}
	if got := readAll(t, r); len(got) != 0 {
		t.Fatalf("still waiting: %v", got)
	}
	unfinished, err := r.Unfinished()
	if err != nil || len(unfinished) != 1 || !unfinished[0].Running || unfinished[0].Call != "call_4" {
		t.Errorf("unfinished = %+v, %v", unfinished, err)
	}
	saved := r.Position()
	sqlite(t, path, "update steps set status = 3 where status = 9;")
	next := readAll(t, r)
	if len(next) != 1 || next[0].Kind != KindToolResult || next[0].Running {
		t.Fatalf("after the answer = %+v", next)
	}
	step := next[0].Seq / rowSpan
	sqlite(t, path, fmt.Sprintf("insert into executor_metadata values (9, x'08041001%s');", fmt.Sprintf("18%02x", step)))
	end := readAll(t, r)
	if len(end) != 1 || end[0].Status != Idle {
		t.Fatalf("after the run = %+v", end)
	}

	restarted := open(t, file, Options{})
	if err := restarted.Resume(saved); err != nil {
		t.Fatal(err)
	}
	diffEvents(t, "a restarted reader", readAll(t, restarted), append(next, end...))

	// Going back to an earlier message deletes steps and uses their numbers again.
	sqlite(t, path, fmt.Sprintf(`delete from steps where idx > %d; delete from executor_metadata where idx = 9;
		insert into steps select %d, step_type, status, error_details, step_payload from steps where idx = 0;`, step-3, step-2))
	if got := texts(readAll(t, r)); got != "Check the shop is up" {
		t.Errorf("after going back = %q", got)
	}
}

func TestReadsAgainAfterAnError(t *testing.T) {
	path := openCodeDB(t)
	// Long unchanged, so only the failure says there is more to read.
	for _, name := range []string{path, path + "-wal"} {
		if err := os.Chtimes(name, time.Time{}, time.Now().Add(-time.Hour)); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
	}
	busy := false
	r := open(t, File{Harness: OpenCode, Path: path, Session: "ses_1"}, Options{SQLite: func(path, query string) ([]string, error) {
		if busy {
			return nil, errors.New("database is locked")
		}
		return SQLiteCommand(path, query)
	}})
	busy = true
	if _, err := r.Next(); err == nil || errors.Is(err, io.EOF) {
		t.Fatalf("error = %v, want the database's", err)
	}
	busy = false
	if len(readAll(t, r)) == 0 {
		t.Error("nothing was read after the error")
	}
}

// Antigravity saves which model wrote a reply a moment after the reply is done,
// and never does for one that was interrupted.
func TestAntigravityReplyWaitsForItsModel(t *testing.T) {
	path := agyDB(t)
	// The last reply was finished this second.
	now := binary.AppendUvarint(nil, uint64(time.Now().Unix()))
	old := binary.AppendUvarint(nil, 1772413297)
	sqlite(t, path, fmt.Sprintf(`create table held as select * from gen_metadata where idx = 4;
		delete from gen_metadata where idx = 4; delete from steps where status = 9;
		update steps set step_payload = unhex(replace(hex(step_payload), '%X', '%X')) where idx = (select max(idx) from steps);`, old, now))
	r := open(t, File{Harness: Antigravity, Path: path}, Options{})
	events := readAll(t, r)
	if last := events[len(events)-1]; last.Kind != KindError {
		t.Fatalf("last event = %s, want the one before the reply", describe(last))
	}
	sqlite(t, path, "insert into gen_metadata select * from held;")
	if next := readAll(t, r); len(next) != 2 || next[1].Usage == nil || next[1].Usage.Model != "gemini-4-neon" {
		t.Errorf("once it is saved = %+v", next)
	}

	interrupted := agyDB(t)
	sqlite(t, interrupted, "delete from gen_metadata where idx = 4; delete from steps where status = 9;")
	events = readAll(t, open(t, File{Harness: Antigravity, Path: interrupted}, Options{}))
	if last := events[len(events)-1]; last.Usage == nil || last.Usage.Model != "" {
		t.Errorf("an old reply with no model call = %s, want its usage", describe(last))
	}
}

func TestAntigravityCommandFailed(t *testing.T) {
	for output, failed := range map[string]bool{
		"Command exited with code 0.\n\nCommand output:\nCommand exited with code 1.\n":                          false,
		"Command exited with code 3.\n\nCommand output:\nno\n":                                                   true,
		"Created At: now\nCompleted At: now\n\n\t\t\t\tCommand exited with code 127.\n\t\t\t\tCommand output:\n": true,
		"Command failed to run: no such folder":                                                                  true,
		"200 OK":                                                                                                 false,
	} {
		ending, _, _ := strings.Cut(output, "Command output:")
		if got := agyCommandFailed.MatchString(ending); got != failed {
			t.Errorf("failed(%q) = %t", output, got)
		}
	}
}

// A database no agent has open has no files beside it, and gains none.
func TestAntigravityLeavesNothingBehind(t *testing.T) {
	path := agyDB(t)
	sqlite(t, path, "pragma wal_checkpoint(truncate);")
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.RemoveAll(path + suffix); err != nil {
			t.Fatal(err)
		}
	}
	if len(readAll(t, open(t, File{Harness: Antigravity, Path: path}, Options{}))) == 0 {
		t.Fatal("no events")
	}
	if beside, _ := filepath.Glob(path + "-*"); len(beside) > 0 {
		t.Errorf("reading left %v", beside)
	}
}

func TestRedact(t *testing.T) {
	key := "sk-" + strings.Repeat("a1", 12)
	for text, want := range map[string]string{
		"export OPENAI_API_KEY=" + key:                                "export OPENAI_API_KEY=[redacted]",
		"use " + key + " here":                                        "use [redacted] here",
		`{"password": "hunter2hunter2"}`:                              `{"password": [redacted]}`,
		"Authorization: Bearer abcdef123456":                          "Authorization: Bearer [redacted]",
		"postgres://app:letmein@db/shop":                              "postgres://[redacted]@db/shop",
		"-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----": "[redacted]",
		"max_tokens: 4096, token = next()":                            "max_tokens: 4096, token = next()",
		"commit 29908e058a1f4f0c9d6b7a8e9f0a1b2c3d4e5f60":             "commit 29908e058a1f4f0c9d6b7a8e9f0a1b2c3d4e5f60",
	} {
		if got := redact(text); got != want {
			t.Errorf("redact(%q) = %q, want %q", text, got, want)
		}
	}
	if got := string(redactJSON([]byte(`{"command":"ls", "timeout":12345678901234567890}`))); got != `{"command":"ls", "timeout":12345678901234567890}` {
		t.Errorf("input with no secret changed to %s", got)
	}

	w := newWriter(t)
	w.write(prompt("my key is "+key) + fmt.Sprintf(`{"type":"assistant","sessionId":"s","timestamp":"2026-03-02T01:00:01Z","message":{"id":"m","model":"x","content":[{"type":"tool_use","id":"t","name":"Login","input":{"password":"letmein","user":"ada","env":"KEY=%s"}}]}}`, key) + "\n")
	for _, event := range readAll(t, open(t, File{Harness: Claude, Path: w.path}, Options{Redact: true})) {
		if text := describe(event); strings.Contains(text, key) || strings.Contains(text, "letmein") {
			t.Errorf("event keeps a secret: %s", text)
		} else if event.Kind == KindToolCall && !strings.Contains(text, `"user":"ada"`) {
			t.Errorf("event lost what is not a secret: %s", text)
		}
	}
}

func TestFollow(t *testing.T) {
	w := newWriter(t)
	w.write(prompt("one"))
	r := open(t, File{Harness: Claude, Path: w.path}, Options{Poll: time.Millisecond})
	var got []Event
	for event, err := range r.Follow(t.Context()) {
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, event)
		if event.Kind != KindMessage {
			continue
		}
		if event.Text == "three" {
			break
		}
		w.append(prompt(map[string]string{"one": "two", "two": "three"}[event.Text]))
	}
	if texts(got) != "one,two,three" {
		t.Errorf("followed %q", texts(got))
	}
}

func TestRoot(t *testing.T) {
	t.Setenv("CODEX_HOME", "")
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, "other"))
	for harness, want := range map[Harness]string{Codex: ".codex/sessions", Claude: "other/projects", Antigravity: ".gemini/antigravity-cli/conversations"} {
		if got, err := Root(harness); err != nil || got != filepath.Join(home, filepath.FromSlash(want)) {
			t.Errorf("Root(%s) = %q, %v", harness, got, err)
		}
	}
	if _, err := Root("cursor"); err == nil {
		t.Error("an unknown harness has a root")
	}
}

func TestSubagents(t *testing.T) {
	files, err := Subagents(File{Harness: Claude, Path: filepath.Join("testdata", "claude", "sess-1.jsonl")})
	if err != nil || len(files) != 2 {
		t.Fatalf("subagents = %v, %v", files, err)
	}
	if files, err := Subagents(files[0]); err != nil || len(files) != 0 {
		t.Errorf("a subagent's own = %v, %v", files, err)
	}
}

func TestLineNumbers(t *testing.T) {
	w := newWriter(t)
	w.write("{}\n{\"a\":1}\n{}\n")
	got, err := LineNumbers(w.path, []int64{11, 0, 3})
	if err != nil || got[0] != 1 || got[3] != 2 || got[11] != 3 {
		t.Errorf("lines = %v, %v", got, err)
	}
}
