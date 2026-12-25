package transcripts

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"math"
	"strconv"
	"strings"
	"time"
)

// Options change how transcripts are read. The zero value works for every
// harness on a computer that has the sqlite3 command.
type Options struct {
	// SQLite runs the queries that read Antigravity and OpenCode. The default,
	// SQLiteCommand, runs sqlite3; SQLiteDriver uses a driver the program has.
	SQLite SQLite
	// Redact blanks text that looks like a credential before events are
	// returned. It knows common shapes only, and cannot catch every secret.
	Redact bool
	// Poll is how often Follow looks for something new. The default is 200ms.
	Poll time.Duration
}

// ErrRewritten is returned when a transcript no longer holds anything a
// position remembers, so the place to go on from is lost. Open it again and
// read it from the start.
var ErrRewritten = errors.New("transcript was rewritten")

// A Position is where a reader is, as text to save. A bare Seq is one too:
// Position("1234") is just after the event with that Seq. The ones a reader
// makes also remember the last records read, which is how it notices that a
// transcript was rewritten and finds its place again.
type Position string

// A row is one record of a transcript: a line of a file or a row of a table.
type row struct {
	// pos orders the rows. An event's Seq is its row's pos plus its place in
	// the row, which is always less than next.
	pos, next int64
	data      []byte
	// key is the same as long as the record is the same.
	key uint64
	// open is a record the harness is still writing, and soon one that is open
	// only for a moment, even if the transcript does not change.
	open, soon bool
}

// A source reads a transcript's rows.
type source interface {
	// rows visits the rows from pos on, in order, until visit returns false. Unless
	// pos is 0 or a row's next, it starts at the first row that begins after pos.
	rows(pos int64, visit func(row) bool) error
	// end is past the last row.
	end() (int64, error)
	// stamp changes when the transcript does.
	stamp() (stamp, error)
	// span is how much to read at first to find a page of events.
	span() int64
}

// A decoder turns the rows of one harness into events, in order.
type decoder interface {
	// decode returns a row's events. It may give one a Seq to place it later in
	// its row; the reader makes them absolute.
	decode(row) []Event
	// ready reports that the rows decoded so far are enough for the next one's
	// events to be the same as if every row had been read.
	ready() bool
	clone() decoder
}

// A Reader reads one transcript. It starts at the beginning, holds no file
// open, and is not safe for concurrent use.
type Reader struct {
	file    File
	options Options
	thread  Thread
	src     source

	dec     decoder
	next    int64   // the pos of the next row to decode
	queue   []row   // rows read and not decoded
	pending []Event // events decoded and not returned
	last    int64   // the Seq of the last event returned, or -1
	marks   []mark  // the last rows decoded
	seen    stamp   // the transcript when it was last read to its end
}

// A mark remembers a row, to find it again.
type mark struct {
	pos int64
	key uint64
}

const (
	maxMarks = 8
	maxQueue = 1 << 20
)

// Open reads who a transcript is about and returns a reader at its start. It
// fails if there is no such transcript; one that is empty is fine.
func Open(file File, options Options) (*Reader, error) {
	if options.SQLite == nil {
		options.SQLite = SQLiteCommand
	}
	if options.Poll <= 0 {
		options.Poll = 200 * time.Millisecond
	}
	r := &Reader{file: file, options: options, last: -1}
	switch file.Harness {
	case Claude, Codex, Pi:
		r.src = lines{file.Path}
	case Antigravity:
		r.src = agySteps{file.Path, options.SQLite}
	case OpenCode:
		r.src = openCodeMessages{file.Path, file.Session, options.SQLite}
	default:
		return nil, fmt.Errorf("no transcript reader for %q", file.Harness)
	}
	if err := r.identify(); err != nil {
		return nil, err
	}
	r.dec = r.decoder(true)
	return r, nil
}

func (r *Reader) identify() (err error) {
	switch r.file.Harness {
	case Claude:
		r.thread, err = claudeThread(r.file.Path, r.src)
	case Codex:
		r.thread, err = codexThread(r.src)
	case Pi:
		r.thread, err = piThread(r.src)
	case Antigravity:
		r.thread, err = agyThread(r.file.Path, r.options.SQLite)
	case OpenCode:
		r.thread, err = openCodeThread(r.file, r.options.SQLite)
	}
	r.thread.Harness = r.file.Harness
	if r.thread.Session == "" {
		r.thread.Session = r.thread.ID
	}
	if r.options.Redact {
		r.thread.Title = redact(r.thread.Title)
	}
	return err
}

// decoder makes the harness's decoder, for reading from the start or, cold,
// from the middle.
func (r *Reader) decoder(start bool) decoder {
	switch r.file.Harness {
	case Claude:
		return &claudeDecoder{thread: &r.thread, warm: start}
	case Codex:
		return &codexDecoder{thread: &r.thread, warm: start}
	case Pi:
		return &piDecoder{started: !start}
	case Antigravity:
		return &agyDecoder{}
	}
	return &openCodeDecoder{thread: &r.thread}
}

// Thread is who the transcript is about.
func (r *Reader) Thread() Thread { return r.thread }

// Next returns the next event, or io.EOF when there is none yet. Calling it
// again after io.EOF returns what has been written since.
func (r *Reader) Next() (Event, error) {
	for len(r.pending) == 0 {
		if len(r.queue) == 0 {
			if err := r.fill(); err != nil {
				return Event{}, err
			}
		}
		if len(r.queue) == 0 {
			return Event{}, io.EOF
		}
		next := r.queue[0]
		r.queue = r.queue[1:]
		if next.open {
			// Only what is already certain about it, and it is read again.
			for _, event := range after(r.events(r.dec.clone(), next), r.last) {
				if event.Status == Blocked {
					r.last = event.Seq
					return event, nil
				}
			}
			return Event{}, io.EOF
		}
		r.pending = after(r.events(r.dec, next), r.last)
		r.passed(next)
	}
	event := r.pending[0]
	r.pending, r.last = r.pending[1:], event.Seq
	return event, nil
}

// fill reads rows into the queue, up to and with the first open one.
func (r *Reader) fill() error {
	now, err := r.src.stamp()
	if err != nil {
		return err
	}
	if now == r.seen && now.settled() {
		return nil
	}
	if len(r.marks) > 0 && now != r.seen {
		if ok, err := r.holds(r.marks[len(r.marks)-1]); err != nil {
			return err
		} else if !ok {
			if err := r.Resume(r.Position()); err != nil {
				return err
			}
			if len(r.pending) > 0 {
				return nil
			}
		}
	}
	var size int
	err = r.src.rows(r.next, func(next row) bool {
		r.queue = append(r.queue, next)
		size += len(next.data)
		return !next.open && size < maxQueue
	})
	if waiting := len(r.queue) > 0 && r.queue[len(r.queue)-1].soon; err == nil && size < maxQueue && !waiting {
		r.seen = now
	}
	if err == nil && r.thread.ID == "" {
		// Only now, so that it covers every row read: the one that says whose
		// session this is may have just been written.
		if err = r.identify(); err != nil {
			r.queue, r.seen = nil, stamp{} // to read them again
		}
	}
	return err
}

// passed records that a row was decoded.
func (r *Reader) passed(done row) {
	r.next = done.next
	if len(r.marks) == maxMarks {
		r.marks = append(r.marks[:0], r.marks[1:]...)
	}
	r.marks = append(r.marks, mark{done.pos, done.key})
}

// events decodes a row and completes its events.
func (r *Reader) events(dec decoder, from row) []Event {
	events := dec.decode(from)
	for i := range events {
		event := &events[i]
		event.Seq = from.pos + max(int64(i), event.Seq)
		if event.Class == "" {
			event.Class = r.thread.Class
		}
		for j := range event.Context {
			event.Context[j].Class = event.Class
		}
		if r.options.Redact {
			redactEvent(event)
		}
	}
	return events
}

// after is the events later than a Seq.
func after(events []Event, seq int64) []Event {
	for i, event := range events {
		if event.Seq > seq {
			return events[i:]
		}
	}
	return nil
}

// Follow returns each event from where the reader is, waiting for new ones
// until ctx is done.
func (r *Reader) Follow(ctx context.Context) iter.Seq2[Event, error] {
	return func(yield func(Event, error) bool) {
		timer := time.NewTimer(0)
		defer timer.Stop()
		for ctx.Err() == nil {
			event, err := r.Next()
			if errors.Is(err, io.EOF) {
				timer.Reset(r.options.Poll)
				select {
				case <-ctx.Done():
				case <-timer.C:
				}
				continue
			}
			if !yield(event, err) || err != nil {
				return
			}
		}
	}
}

// Before returns the last n events before the one with this Seq, oldest first,
// and does not move the reader. There are no earlier ones when it returns
// fewer than n.
func (r *Reader) Before(seq int64, n int) ([]Event, error) {
	if n <= 0 {
		return nil, nil
	}
	past, err := r.replay(seq, n)
	return past.events, err
}

// Tail returns the latest n events and moves the reader to the end, so that
// Next and Follow go on from there.
func (r *Reader) Tail(n int) ([]Event, error) {
	past, err := r.replay(math.MaxInt64, max(n, 1))
	if err != nil {
		return nil, err
	}
	r.reset(past)
	if len(past.events) > 0 {
		r.last = past.events[len(past.events)-1].Seq
	}
	return past.events[max(0, len(past.events)-n):], nil
}

// Unfinished returns the events of what the agent is still writing: a line
// with no end yet, or a reply or tool call in progress. They may change, and
// come again from Next when they are done. It does not move the reader.
func (r *Reader) Unfinished() ([]Event, error) {
	dec := r.dec.clone()
	var events []Event
	seen := func(next row) bool {
		events = append(events, after(r.events(dec, next), r.last)...)
		return true
	}
	for _, next := range r.queue {
		seen(next)
	}
	from := r.next
	if len(r.queue) > 0 {
		from = r.queue[len(r.queue)-1].next
	}
	return events, r.src.rows(from, seen)
}

// Position is the reader's place, just after the last event it returned.
func (r *Reader) Position() Position {
	if r.last < 0 {
		return ""
	}
	text := strconv.FormatInt(r.last, 10)
	for _, m := range r.marks {
		text += fmt.Sprintf(" %d:%x", m.pos, m.key)
	}
	return Position(text)
}

// Position is just after the event. It is only a number, so a reader that
// resumes there cannot tell whether the transcript was rewritten since.
func (e Event) Position() Position { return Position(strconv.FormatInt(e.Seq, 10)) }

func (p Position) parse() (seq int64, marks []mark, err error) {
	fields := strings.Fields(string(p))
	if len(fields) == 0 {
		return -1, nil, nil
	}
	if seq, err = strconv.ParseInt(fields[0], 10, 64); err != nil {
		return 0, nil, fmt.Errorf("invalid transcript position %q", p)
	}
	for _, field := range fields[1:] {
		var m mark
		if _, err := fmt.Sscanf(field, "%d:%x", &m.pos, &m.key); err != nil {
			return 0, nil, fmt.Errorf("invalid transcript position %q", p)
		}
		marks = append(marks, m)
	}
	return seq, marks, nil
}

// Resume moves the reader to a position. If the transcript was rewritten
// since, it goes on after the last record it still holds, and returns
// ErrRewritten when it holds none the position remembers.
func (r *Reader) Resume(p Position) error {
	seq, marks, err := p.parse()
	if err != nil {
		return err
	}
	if seq < 0 {
		r.reset(past{dec: r.decoder(true)})
		return nil
	}
	if seq, marks, err = r.locate(seq, marks); err != nil {
		return err
	}
	past, err := r.replay(seq+1, 1)
	if err != nil {
		return err
	}
	r.reset(past)
	r.last, r.marks = seq, marks
	r.pending = after(past.row, seq)
	return nil
}

// locate finds a position's Seq in the transcript as it is now.
func (r *Reader) locate(seq int64, marks []mark) (int64, []mark, error) {
	if len(marks) == 0 {
		if end, err := r.src.end(); err != nil || seq < end {
			return seq, nil, err
		}
		return 0, nil, ErrRewritten
	}
	newest := len(marks) - 1
	if ok, err := r.holds(marks[newest]); err != nil || ok {
		return seq, marks, err
	}
	found, place := -1, row{}
	err := r.src.rows(0, func(at row) bool {
		for i := newest; i >= max(found, 0); i-- {
			if marks[i].key == at.key {
				found, place = i, at
				break
			}
		}
		return !at.open
	})
	if err != nil {
		return 0, nil, err
	}
	if found < 0 {
		return 0, nil, ErrRewritten
	}
	kept := []mark{{place.pos, place.key}}
	if within := seq - marks[found].pos; within >= 0 && within < place.next-place.pos && found == newest {
		return place.pos + within, kept, nil
	}
	return place.next - 1, kept, nil
}

// holds reports whether the transcript still has a row where it was.
func (r *Reader) holds(m mark) (held bool, err error) {
	err = r.src.rows(m.pos, func(at row) bool {
		held = at.pos == m.pos && at.key == m.key
		return false
	})
	return held, err
}

// A past is what replaying part of a transcript gives.
type past struct {
	events []Event
	row    []Event // all the events of the last row
	dec    decoder
	next   int64
	marks  []mark
}

func (r *Reader) reset(p past) {
	r.dec, r.next, r.marks = p.dec, p.next, p.marks
	r.queue, r.pending, r.last, r.seen = nil, nil, -1, stamp{}
}

// replay decodes the finished rows that begin before a Seq, starting far
// enough back for the last n events before it to be the same as if the whole
// transcript had been read.
func (r *Reader) replay(before int64, n int) (past, error) {
	end, err := r.src.end()
	if err != nil {
		return past{}, err
	}
	before = min(before, end)
	for span := r.src.span(); ; span *= 4 {
		from := max(0, before-span)
		p := past{dec: r.decoder(from == 0), next: from}
		ready := from == 0
		err := r.src.rows(from, func(at row) bool {
			if at.pos >= before || at.open {
				return false
			}
			events := r.events(p.dec, at)
			p.next, p.row = at.next, events
			p.marks = append(p.marks, mark{at.pos, at.key})
			if ready = ready || p.dec.ready(); ready {
				p.events = append(p.events, events...)
			}
			return true
		})
		if err != nil {
			return past{}, err
		}
		if r.thread.ID == "" {
			// These rows were read before anything said whose session this is.
			if err := r.identify(); err != nil {
				return past{}, err
			}
			if r.thread.ID != "" {
				return r.replay(before, n)
			}
		}
		if from > 0 && len(p.events) < n {
			continue
		}
		p.marks = p.marks[max(0, len(p.marks)-maxMarks):]
		for len(p.events) > 0 && p.events[len(p.events)-1].Seq >= before {
			p.events = p.events[:len(p.events)-1]
		}
		if from > 0 && len(p.events) < n {
			continue
		}
		p.events = p.events[max(0, len(p.events)-n):]
		return p, nil
	}
}
