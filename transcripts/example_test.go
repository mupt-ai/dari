package transcripts_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"

	"github.com/mupt-ai/dari/transcripts"
)

const path = "testdata/claude/sess-1.jsonl"

func Example() {
	file := transcripts.File{Harness: transcripts.Claude, Path: path}
	r, err := transcripts.Open(file, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	for {
		event, err := r.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			log.Fatal(err)
		}
		switch event.Kind {
		case transcripts.KindMessage:
			if event.From != transcripts.FromHarness {
				fmt.Printf("%s: %s\n", event.From, event.Text)
			}
		case transcripts.KindToolCall:
			fmt.Printf("  %s %s\n", event.Tool, event.Input)
		}
	}
	// Output:
	// user: Fix the flaky checkout test
	// self: I'll run it first.
	//   Bash {"command":"npm test checkout","timeout":60000}
	//   Agent {"description":"Find the race","prompt":"Find what the test races."}
	// user: Keep the test's name
	// agent: The schema changed, pull main first.
	// self: The test races the cart. It now waits for the total.
	// self: The build passed.
	// user: Now check the mobile layout
	// [image]
	//   Read {"file_path":"/work/shop/cart.css"}
}

func ExampleList() {
	files, err := transcripts.List(transcripts.Claude, "testdata/claude", transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	for _, file := range files {
		r, err := transcripts.Open(file, transcripts.Options{})
		if err != nil {
			log.Fatal(err)
		}
		thread := r.Thread()
		fmt.Printf("%s %s, started by %q: %s\n", thread.Class, thread.ID, thread.Parent, thread.Title)
	}
	// Output:
	// subagent a1, started by "sess-1": Find the race
	// workflow b1, started by "sess-1": review:cart
	// main sess-1, started by "":
}

func ExampleReader_Before() {
	r, err := transcripts.Open(transcripts.File{Harness: transcripts.Claude, Path: path}, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	// The latest page, then the one before it.
	page, err := r.Tail(3)
	if err != nil {
		log.Fatal(err)
	}
	earlier, err := r.Before(page[0].Seq, 3)
	if err != nil {
		log.Fatal(err)
	}
	for _, event := range append(earlier, page...) {
		fmt.Println(event.Seq, event.Kind)
	}
	// Output:
	// 5910 status
	// 6220 tool_call
	// 6221 usage
	// 6695 tool_result
	// 6930 message
	// 6931 status
}

func ExampleReader_Follow() {
	r, err := transcripts.Open(transcripts.File{Harness: transcripts.Claude, Path: path}, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	for event, err := range r.Follow(ctx) {
		if err != nil {
			log.Fatal(err)
		}
		if event.Kind == transcripts.KindStatus {
			fmt.Println(event.Status)
		}
		if event.Status == transcripts.Idle {
			stop()
		}
	}
	// Output:
	// working
	// idle
}

func ExampleReader_Resume() {
	file, goOn, done := unfinishedSession()
	defer done()

	first, err := transcripts.Open(file, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	if _, err := first.Tail(100); err != nil {
		log.Fatal(err)
	}
	saved := string(first.Position()) // text, to keep wherever you like

	goOn() // the agent writes more while nobody is reading

	second, err := transcripts.Open(file, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	err = second.Resume(transcripts.Position(saved))
	if errors.Is(err, transcripts.ErrRewritten) {
		// The place is gone. Read the transcript from the start.
	} else if err != nil {
		log.Fatal(err)
	}
	event, err := second.Next()
	fmt.Println(event.Kind, event.Status, err)
	// Output:
	// status idle <nil>
}

// unfinishedSession is a session whose first turn has not ended, and a
// function that writes the rest of it.
func unfinishedSession() (file transcripts.File, goOn, done func()) {
	dir, err := os.MkdirTemp("", "transcripts")
	if err != nil {
		log.Fatal(err)
	}
	all, err := os.ReadFile(path)
	if err != nil {
		log.Fatal(err)
	}
	file = transcripts.File{Harness: transcripts.Claude, Path: filepath.Join(dir, "sess-1.jsonl")}
	write := func(lines []byte) {
		if err := os.WriteFile(file.Path, lines, 0o600); err != nil {
			log.Fatal(err)
		}
	}
	write(all[:strings.Index(string(all), `{"type":"system"`)])
	return file, func() { write(all) }, func() { os.RemoveAll(dir) }
}

func ExampleOptions_redact() {
	file, done := sessionSaying("Log in with password=correct-horse")
	defer done()

	r, err := transcripts.Open(file, transcripts.Options{Redact: true})
	if err != nil {
		log.Fatal(err)
	}
	event, err := r.Next()
	fmt.Println(event.Text, err)
	// Output:
	// Log in with password=[redacted] <nil>
}

func sessionSaying(text string) (file transcripts.File, done func()) {
	dir, err := os.MkdirTemp("", "transcripts")
	if err != nil {
		log.Fatal(err)
	}
	file = transcripts.File{Harness: transcripts.Claude, Path: filepath.Join(dir, "sess-2.jsonl")}
	line := fmt.Sprintf(`{"type":"user","sessionId":"sess-2","timestamp":"2026-03-02T01:00:00Z","message":{"role":"user","content":%q}}`+"\n", text)
	if err := os.WriteFile(file.Path, []byte(line), 0o600); err != nil {
		log.Fatal(err)
	}
	return file, func() { os.RemoveAll(dir) }
}

// Usage events carry what a response cost. The last one for a response counts.
func Example_usage() {
	r, err := transcripts.Open(transcripts.File{Harness: transcripts.Codex, Path: "testdata/codex/rollout-main.jsonl"}, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	events, err := r.Tail(1000)
	if err != nil {
		log.Fatal(err)
	}
	responses := map[string]transcripts.Usage{}
	for _, event := range events {
		if event.Kind == transcripts.KindUsage {
			responses[event.Response] = *event.Usage
		}
	}
	var output, cached int
	for _, usage := range responses {
		output += usage.OutputTokens
		cached += usage.CacheReadTokens
	}
	fmt.Println(len(responses), "responses,", output, "tokens out,", cached, "read from cache")
	// Output:
	// 7 responses, 187 tokens out, 6400 read from cache
}

func Example_json() {
	r, err := transcripts.Open(transcripts.File{Harness: transcripts.Claude, Path: path}, transcripts.Options{})
	if err != nil {
		log.Fatal(err)
	}
	events, err := r.Before(1<<62, 4)
	if err != nil {
		log.Fatal(err)
	}
	text, err := json.MarshalIndent(events[0], "", "  ")
	fmt.Println(string(text), err)
	// Output:
	// {
	//   "seq": 6221,
	//   "kind": "usage",
	//   "time": "2026-03-02T01:02:07Z",
	//   "class": "main",
	//   "response": "msg_4",
	//   "usage": {
	//     "id": "msg_4",
	//     "model": "claude-opus-5-6",
	//     "started": "2026-03-02T01:02:05Z",
	//     "stop": "tool_use",
	//     "input_tokens": 4,
	//     "output_tokens": 11,
	//     "cache_read_tokens": 200,
	//     "cache_write_tokens": 30,
	//     "reasoning_tokens": 0
	//   }
	// } <nil>
}
