package transcripts

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Antigravity CLI keeps each conversation in a SQLite database of its own. A
// row of its steps table is a protobuf message with no published schema, so
// only the fields known to hold something are read. A step's row changes until
// the step is over.

// The step types that say something, and where.
const (
	agyUser       = 14  // 19.2 the prompt
	agyAssistant  = 15  // 20.1 the reply, 20.3 its reasoning, 20.7 its tool calls
	agyError      = 17  // 24.3.2 what went wrong
	agyCheckpoint = 23  // 30.5 the summary the conversation was replaced with
	agySystem     = 101 // 114.1 a message from Antigravity or another agent
	agyTool       = 132 // 5.4 the call, 140.2.1 its output
)

// The states of a step.
const (
	agyDone     = 3
	agyInvalid  = 4
	agyCleared  = 5
	agyCanceled = 6
	agyFailed   = 7
	agyWaiting  = 9
)

// The times in a step, by field.
const (
	agyCreated   = 1
	agyCompleted = 8
)

// agySaves is how long after a reply to wait for Antigravity to save its model
// call, which takes a few milliseconds. Whatever comes after the reply waits
// too, even in a session that has moved on: events are read in order, so one
// read ahead of the reply would make a resumed reader miss the reply.
const agySaves = 2 * time.Second

// agyRunEnd stands for the end of a run, which has a table of its own. It is
// placed after the run's last step.
const agyRunEnd = -1

type agySteps struct {
	path  string
	query SQLite
}

type agyRow struct {
	Index   int64
	Type    int
	Status  int
	Payload []byte
	Error   []byte
	Model   string
	// Asked is the model Antigravity asked for, where Model is the one that
	// answered.
	Asked string
	// Unsaved marks a reply whose Model or Asked is not in the database.
	Unsaved bool
}

func (s agySteps) rows(pos int64, visit func(row) bool) error {
	runs, err := s.runs()
	if err != nil {
		return err
	}
	for from := pos / rowSpan; ; {
		rows, err := s.query(s.path, fmt.Sprintf(`select json_array(idx, step_type, status, hex(step_payload), hex(error_details), (
			select coalesce(max(idx), -1) from steps where step_type in (%d, %d))) from steps where idx >= %d order by idx limit %d`,
			agyUser, agyAssistant, from, rowBatch))
		if err != nil {
			return err
		}
		steps, latest, err := s.steps(rows, runs)
		if err != nil {
			return err
		}
		for _, step := range steps {
			data, err := json.Marshal(step)
			if err != nil {
				return err
			}
			// A run can end later than its last step does, so the step's span
			// keeps its last place for that.
			at := row{pos: step.Index * rowSpan, next: (step.Index+1)*rowSpan - 1, data: data, open: step.Index >= latest && !agyOver(step.Status)}
			// Which model wrote a reply is saved a moment after the reply is done,
			// or never when it was interrupted.
			at.soon = step.Unsaved && time.Since(step.time(agyCompleted)) < agySaves
			at.open = at.open || at.soon
			at.key = hash(fmt.Sprint(step.Type, step.time(agyCreated)))
			if at.pos >= pos && !visit(at) {
				return nil
			}
			if _, ended := runs[step.Index]; ended && at.next >= pos {
				step.Type = agyRunEnd
				if at.data, err = json.Marshal(step); err != nil {
					return err
				}
				if !visit(row{pos: at.next, next: at.next + 1, data: at.data, key: at.key + 1}) {
					return nil
				}
			}
			from = step.Index + 1
		}
		if len(rows) < rowBatch {
			return nil
		}
	}
}

func agyOver(status int) bool {
	switch status {
	case agyDone, agyInvalid, agyCleared, agyCanceled, agyFailed:
		return true
	}
	return false
}

// steps reads rows of the steps table, and the index of the last step that
// shows the ones before it are over. The model's name is not in a step but in
// a table of model calls that the step gives its place in.
func (s agySteps) steps(rows []string, runs map[int64]string) (steps []agyRow, latest int64, err error) {
	first, last := int64(math.MaxInt64), int64(-1)
	steps = make([]agyRow, len(rows))
	for i, text := range rows {
		var payload, failure string
		step := &steps[i]
		if err := json.Unmarshal([]byte(text), &[]any{&step.Index, &step.Type, &step.Status, &payload, &failure, &latest}); err != nil {
			return nil, 0, fmt.Errorf("read %s: %w", s.path, err)
		}
		if step.Payload, err = hex.DecodeString(payload); err != nil {
			return nil, 0, fmt.Errorf("read %s: %w", s.path, err)
		}
		if step.Error, err = hex.DecodeString(failure); err != nil {
			return nil, 0, fmt.Errorf("read %s: %w", s.path, err)
		}
		if step.Type == agyAssistant {
			first, last = min(first, step.call()), max(last, step.call())
		}
	}
	if last < 0 {
		return steps, latest, nil
	}
	calls, err := s.query(s.path, fmt.Sprintf("select json_array(idx, hex(data)) from gen_metadata where idx between %d and %d or idx = (select max(idx) from gen_metadata) order by idx", first, last))
	if err != nil {
		return nil, 0, err
	}
	models := map[int64]string{}
	// The latest call has the settings of the run that is not over.
	var asking string
	for _, text := range calls {
		var index int64
		var data string
		if err := json.Unmarshal([]byte(text), &[]any{&index, &data}); err != nil {
			return nil, 0, fmt.Errorf("read %s: %w", s.path, err)
		}
		call, err := hex.DecodeString(data)
		if err != nil {
			return nil, 0, fmt.Errorf("read %s: %w", s.path, err)
		}
		models[index], asking = pbText(call, 1, 19), pbText(call, 3, 28)
	}
	ends := slices.Sorted(maps.Keys(runs))
	for i := range steps {
		if steps[i].Type == agyAssistant {
			model, saved := models[steps[i].call()]
			steps[i].Model, steps[i].Asked = model, asking
			if run, _ := slices.BinarySearch(ends, steps[i].Index); run < len(ends) {
				steps[i].Asked = runs[ends[run]]
			}
			// Antigravity moves what it asked for as the run goes on, so for an
			// instant it can be in neither place.
			steps[i].Unsaved = !saved || steps[i].Asked == ""
		}
	}
	return steps, latest, nil
}

// runs is the model asked for in each run that ended, by the run's last step. A
// run is the work the agent does on its own between two messages.
func (s agySteps) runs() (map[int64]string, error) {
	rows, err := s.query(s.path, "select json_array(hex(data)) from executor_metadata")
	if err != nil {
		return nil, err
	}
	runs := make(map[int64]string, len(rows))
	for _, text := range rows {
		var data string
		if err := json.Unmarshal([]byte(text), &[]any{&data}); err != nil {
			return nil, fmt.Errorf("read %s: %w", s.path, err)
		}
		run, err := hex.DecodeString(data)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", s.path, err)
		}
		runs[pbInt(run, 3)] = pbText(run, 10, 1, 28)
	}
	return runs, nil
}

func (s agySteps) end() (int64, error) {
	rows, err := s.query(s.path, "select json_array(coalesce(max(idx) + 1, 0)) from steps")
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	var end int64
	err = json.Unmarshal([]byte(rows[0]), &[]any{&end})
	return end * rowSpan, err
}

func (s agySteps) stamp() (stamp, error) { return fileStamp(s.path) }

func (s agySteps) span() int64 { return 100 * rowSpan }

// call is the place in the table of model calls of the one that wrote a step.
func (r agyRow) call() int64 { return pbInt(r.Payload, 5, 20, 3) }

func (r agyRow) time(field int) time.Time {
	seconds := pbInt(r.Payload, 5, field, 1)
	if seconds == 0 {
		return time.Time{}
	}
	return time.Unix(seconds, pbInt(r.Payload, 5, field, 2)).UTC()
}

func agyThread(path string, query SQLite) (Thread, error) {
	rows, err := query(path, "select json_array(cascade_id, (select hex(data) from trajectory_metadata_blob where id = 'main')) from trajectory_meta limit 1")
	if err != nil || len(rows) == 0 {
		return Thread{}, err
	}
	thread := Thread{Class: Unknown}
	var data *string
	if err := json.Unmarshal([]byte(rows[0]), &[]any{&thread.ID, &data}); err != nil {
		return thread, fmt.Errorf("read %s: %w", path, err)
	}
	if data == nil {
		return thread, nil
	}
	meta, err := hex.DecodeString(*data)
	if err != nil {
		return thread, fmt.Errorf("read %s: %w", path, err)
	}
	thread.Class, thread.Session = Main, pbText(meta, 6)
	if thread.Parent = pbText(meta, 5); thread.Parent != "" {
		thread.Class, thread.AgentType = Subagent, pbText(meta, 8, 1)
	}
	if folder, err := url.Parse(pbText(meta, 1, 1)); err == nil && folder.Scheme == "file" {
		thread.Dir = folder.Path
	}
	return thread, nil
}

var agyCommandFailed = regexp.MustCompile(`(?m)^\s*Command (?:exited with code -?(?:[1-9]\d*)\.|failed to run: )`)

type agyDecoder struct{}

func (d *agyDecoder) ready() bool    { return true }
func (d *agyDecoder) clone() decoder { return d }

func (d *agyDecoder) decode(at row) []Event {
	var step agyRow
	if json.Unmarshal(at.data, &step) != nil {
		return nil
	}
	created := step.time(agyCreated)
	done := firstTime(step.time(agyCompleted), created)
	switch step.Type {
	case agyRunEnd:
		return []Event{status(done, Idle)}
	case agyUser:
		return []Event{message(created, FromUser, "user", pbText(step.Payload, 19, 2)), status(created, Working)}
	case agySystem:
		return d.system(step, created)
	case agyCheckpoint:
		summary := pbText(step.Payload, 30, 5)
		return []Event{{Kind: KindCompaction, Class: Compaction, Time: created, Text: summary, Context: []Event{message(created, FromHarness, "user", summary)}}}
	case agyError:
		return []Event{{Kind: KindError, Time: created, Text: pbText(step.Payload, 24, 3, 2)}}
	case agyAssistant:
		return d.assistant(at, step, created, done)
	case agyTool:
		return d.tool(at, step, created, done)
	}
	return nil
}

func (d *agyDecoder) system(step agyRow, created time.Time) []Event {
	event := message(created, FromHarness, "user", pbText(step.Payload, 114, 1))
	kind := pbText(step.Payload, 114, 3)
	if kind == "agent_message" {
		event.From, event.Agent = FromAgent, pbText(step.Payload, 114, 4, 3)
	}
	if strings.HasPrefix(kind, "hook_") {
		return []Event{event}
	}
	return []Event{event, status(created, Working)}
}

func (d *agyDecoder) assistant(at row, step agyRow, created, done time.Time) []Event {
	reply := pbAll(step.Payload, 20)
	if len(reply) == 0 {
		return nil
	}
	body, used := reply[0].bytes, step.Payload
	id := pbText(body, 6)
	thinking := int(pbInt(used, 5, 9, 9))
	var events []Event
	if text := pbText(body, 3); text != "" || thinking > 0 {
		events = append(events, Event{Kind: KindReasoning, Time: done, Response: id, Text: text, Hidden: text == ""})
	}
	if text := pbText(body, 1); text != "" {
		event := message(done, FromSelf, "assistant", text)
		event.Response = id
		events = append(events, event)
	}
	stop := StopEnd
	for _, call := range pbAll(body, 7) {
		stop = StopTools
		events = append(events, Event{
			Kind: KindToolCall, Time: done, Response: id, Call: pbText(call.bytes, 1), Tool: pbText(call.bytes, 2),
			ToolKind: "function", Input: jsonInput(pbText(call.bytes, 3)),
		})
	}
	if at.open {
		return events
	}
	switch step.Status {
	case agyCanceled:
		stop = StopAborted
	case agyFailed, agyInvalid:
		stop = StopError
	}
	return append(events, Event{Kind: KindUsage, Time: done, Response: id, Usage: &Usage{
		ID: id, Model: step.Model, Routed: routed("", step.Asked), Started: created, Stop: stop,
		InputTokens: int(pbInt(used, 5, 9, 2)), OutputTokens: int(pbInt(used, 5, 9, 3)), ReasoningTokens: thinking,
		CacheReadTokens: int(pbInt(used, 5, 9, 5)), CacheWriteTokens: int(pbInt(used, 5, 9, 4)),
	}})
}

// tool reads a tool call's result. The call itself is on the assistant's step.
func (d *agyDecoder) tool(at row, step agyRow, created, done time.Time) []Event {
	result := Event{
		// A live reader reports that a step waits, then its result, which keeps
		// the second place even when nobody saw it wait.
		Seq:  1,
		Kind: KindToolResult, Time: done, Call: pbText(step.Payload, 5, 4, 1), ToolKind: "function",
		Text: pbText(step.Payload, 140, 2, 1), Running: at.open,
	}
	switch step.Status {
	case agyInvalid, agyFailed:
		result.Failed, result.Error = true, pbText(step.Error, 2)
	case agyCanceled:
		result.Failed, result.Error = true, "canceled"
	}
	switch pbText(step.Payload, 5, 4, 2) {
	case "run_command":
		// How a command ended comes ahead of what it printed.
		ending, _, _ := strings.Cut(result.Text, "Command output:")
		result.Failed = result.Failed || agyCommandFailed.MatchString(ending)
	case "invoke_subagent":
		result.Agent = pbText(step.Payload, 140, 2, 6, 2, 2, 1)
	}
	if at.open && step.Status == agyWaiting {
		return []Event{status(created, Blocked), result}
	}
	return []Event{result}
}
