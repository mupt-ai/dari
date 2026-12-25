// Command transcripts reads an agent's sessions with the transcripts package
// while the agent runs, for the end-to-end tests. Given a harness, it follows
// every transcript that appears under that harness's root until its standard
// input closes, then prints each one's thread and events as JSON.
//
// It reads each transcript four ways: with one reader that follows it live,
// with one replaced from its saved position at every look, from the start once
// the agent is done, and by paging back from the end. It fails unless all four
// give the same events.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/mupt-ai/dari/transcripts"
)

func main() {
	if err := run(transcripts.Harness(os.Args[1])); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

type result struct {
	Path   string              `json:"path"`
	Thread transcripts.Thread  `json:"thread"`
	Events []transcripts.Event `json:"events"`
	// Live is how many of the events were read before the agent exited.
	Live int `json:"live"`
	// Waited is whether both live readers saw the agent wait for a person.
	Waited bool `json:"waited"`
}

// A watched transcript, and what each live reader has seen of it.
type watched struct {
	file      transcripts.File
	live      *transcripts.Reader
	followed  []transcripts.Event
	position  transcripts.Position
	restarted []transcripts.Event
}

func run(harness transcripts.Harness) error {
	root, err := transcripts.Root(harness)
	if err != nil {
		return err
	}
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		close(done)
	}()
	transcriptsFound := map[string]*watched{}
	var order []*watched
	look := func() error {
		files, err := transcripts.List(harness, root, transcripts.Options{})
		if err != nil {
			return err
		}
		for _, file := range files {
			key := file.Path + "\x00" + file.Session
			if transcriptsFound[key] == nil {
				transcriptsFound[key] = &watched{file: file}
				order = append(order, transcriptsFound[key])
			}
		}
		var failed error
		for _, w := range order {
			failed = errors.Join(failed, w.look())
		}
		return failed
	}
	for running := true; running; {
		select {
		case <-done:
			running = false
		case <-time.After(50 * time.Millisecond):
			// Nothing is there at first, and a database can be half made.
			_ = look()
		}
	}
	seen := make([]int, len(order))
	for i, w := range order {
		seen[i] = len(w.followed)
	}
	if err := look(); err != nil {
		return err
	}
	results := []result{}
	for i, w := range order {
		all, thread, err := w.check()
		if err != nil {
			return fmt.Errorf("%s: %w", w.file.Path, err)
		}
		live := 0
		if i < len(seen) {
			live = seen[i]
		}
		results = append(results, result{Path: strings.TrimPrefix(w.file.Path, root), Thread: thread, Events: all, Live: live, Waited: waited(w.followed) && waited(w.restarted)})
	}
	return json.NewEncoder(os.Stdout).Encode(results)
}

// look reads what is new with both live readers.
func (w *watched) look() error {
	if w.live == nil {
		r, err := transcripts.Open(w.file, transcripts.Options{})
		if err != nil {
			return err
		}
		w.live = r
	}
	err := drain(w.live, &w.followed)
	r, opened := transcripts.Open(w.file, transcripts.Options{})
	if opened != nil {
		return errors.Join(err, opened)
	}
	if resumed := r.Resume(w.position); resumed != nil {
		return errors.Join(err, resumed)
	}
	err = errors.Join(err, drain(r, &w.restarted))
	w.position = r.Position()
	return err
}

func drain(r *transcripts.Reader, into *[]transcripts.Event) error {
	for {
		event, err := r.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		*into = append(*into, event)
	}
}

// check reads the finished transcript from the start, and compares the other
// ways of reading it with that.
func (w *watched) check() ([]transcripts.Event, transcripts.Thread, error) {
	r, err := transcripts.Open(w.file, transcripts.Options{})
	if err != nil {
		return nil, transcripts.Thread{}, err
	}
	all := []transcripts.Event{}
	if err := drain(r, &all); err != nil {
		return nil, transcripts.Thread{}, err
	}
	const page = 3
	paged, err := r.Tail(page)
	for err == nil && len(paged) > 0 && paged[0].Seq > all[0].Seq {
		var earlier []transcripts.Event
		if earlier, err = r.Before(paged[0].Seq, page); len(earlier) == 0 {
			break
		}
		paged = append(earlier, paged...)
	}
	return all, r.Thread(), errors.Join(err,
		same("following it live", w.followed, all),
		same("restarting while it ran", w.restarted, all),
		same("paging back", paged, all))
}

func waited(events []transcripts.Event) bool {
	return slices.ContainsFunc(events, func(event transcripts.Event) bool { return event.Status == transcripts.Blocked })
}

func same(how string, got, want []transcripts.Event) error {
	// Only a live reader sees that an agent waited.
	kept := make([]transcripts.Event, 0, len(got))
	for _, event := range got {
		if event.Status != transcripts.Blocked {
			kept = append(kept, event)
		}
	}
	for i := 0; i < len(kept) || i < len(want); i++ {
		if i < len(kept) && i < len(want) && reflect.DeepEqual(kept[i], want[i]) {
			continue
		}
		at := func(events []transcripts.Event) string {
			if i >= len(events) {
				return "nothing"
			}
			text, _ := json.Marshal(events[i])
			return string(text)
		}
		return fmt.Errorf("%s gave %d events, not %d; event %d is\n%s\nnot\n%s", how, len(kept), len(want), i, at(kept), at(want))
	}
	return nil
}
