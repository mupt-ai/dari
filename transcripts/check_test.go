package transcripts

import (
	"errors"
	"io"
	"reflect"
	"testing"
)

// readAll is every event from where a reader is.
func readAll(t *testing.T, r *Reader) []Event {
	t.Helper()
	var events []Event
	for {
		event, err := r.Next()
		if errors.Is(err, io.EOF) {
			return events
		}
		if err != nil {
			t.Fatal(err)
		}
		events = append(events, event)
	}
}

func open(t *testing.T, file File, options Options) *Reader {
	t.Helper()
	r, err := Open(file, options)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func diffEvents(t *testing.T, what string, got, want []Event) {
	t.Helper()
	for i := 0; i < len(got) || i < len(want); i++ {
		switch {
		case i >= len(got):
			t.Fatalf("%s: missing %d events, from seq %d %s", what, len(want)-i, want[i].Seq, want[i].Kind)
		case i >= len(want):
			t.Fatalf("%s: %d extra events, from seq %d %s", what, len(got)-i, got[i].Seq, got[i].Kind)
		case !reflect.DeepEqual(got[i], want[i]):
			g, w := got[i], want[i]
			g.Text, w.Text, g.Input, w.Input = "", "", nil, nil
			t.Fatalf("%s: event %d is\n%+v %+v, want\n%+v %+v", what, i, g, g.Usage, w, w.Usage)
		}
	}
}

// checkEveryWayToRead reads a transcript from the start, then checks that
// paging back through it and resuming inside it give the same events.
func checkEveryWayToRead(t *testing.T, file File, options Options, page, resumes int) []Event {
	t.Helper()
	r := open(t, file, options)
	var all []Event
	var positions []Position
	for {
		event, err := r.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if len(all) > 0 && event.Seq <= all[len(all)-1].Seq {
			t.Fatalf("seq %d follows %d", event.Seq, all[len(all)-1].Seq)
		}
		all, positions = append(all, event), append(positions, r.Position())
	}

	back := open(t, file, options)
	events, err := back.Tail(page)
	if err != nil {
		t.Fatal(err)
	}
	// A step that waits for a person comes after the tail, which stops at it.
	events = append(events, readAll(t, back)...)
	for len(events) > 0 && events[0].Seq != all[0].Seq {
		earlier, err := back.Before(events[0].Seq, page)
		if err != nil {
			t.Fatal(err)
		}
		if len(earlier) == 0 {
			t.Fatalf("nothing before seq %d", events[0].Seq)
		}
		events = append(earlier, events...)
	}
	diffEvents(t, "paging back", events, all)

	for i := 0; i < len(all); i += max(1, len(all)/resumes) {
		_, bare, _ := Position(positions[i]).parse()
		if len(bare) == 0 {
			t.Fatalf("position %q remembers nothing", positions[i])
		}
		for _, p := range []Position{positions[i], all[i].Position()} {
			again := open(t, file, options)
			if err := again.Resume(p); err != nil {
				t.Fatalf("resume at %q: %v", p, err)
			}
			diffEvents(t, "resuming", readAll(t, again), all[i+1:])
		}
	}
	return all
}
