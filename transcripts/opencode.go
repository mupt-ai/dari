package transcripts

import (
	"encoding/json"
	"fmt"
	"time"
)

// OpenCode keeps every session in one SQLite database, with a row for each
// message. An assistant message is one model response, and holds the results of
// the tools it called; its row changes until it is complete.

type openCodeMessages struct {
	path, session string
	query         SQLite
}

type openCodeRow struct {
	Seq      int64
	ID, Type string
	Data     string
	// Latest is the last message that shows the ones before it are over.
	Latest int64
}

func (s openCodeMessages) rows(pos int64, visit func(row) bool) error {
	for from := (pos + rowSpan - 1) / rowSpan; ; {
		rows, err := s.query(s.path, fmt.Sprintf(`select json_array(seq, id, type, data, (
			select coalesce(max(seq), -1) from session_message where session_id = %[1]s and type in ('user', 'assistant', 'idle')))
			from session_message where session_id = %[1]s and seq >= %[2]d order by seq limit %[3]d`, sqlText(s.session), from, rowBatch))
		if err != nil {
			return err
		}
		for _, text := range rows {
			var r openCodeRow
			if err := json.Unmarshal([]byte(text), &[]any{&r.Seq, &r.ID, &r.Type, &r.Data, &r.Latest}); err != nil {
				return fmt.Errorf("read %s: %w", s.path, err)
			}
			data, err := json.Marshal(r)
			if err != nil {
				return err
			}
			next := row{pos: r.Seq * rowSpan, next: (r.Seq + 1) * rowSpan, data: data, key: hash(r.ID), open: openCodeOpen(r)}
			if !visit(next) {
				return nil
			}
			from = r.Seq + 1
		}
		if len(rows) < rowBatch {
			return nil
		}
	}
}

func openCodeOpen(r openCodeRow) bool {
	if r.Seq < r.Latest {
		return false
	}
	var m openCodeMessage
	if json.Unmarshal([]byte(r.Data), &m) != nil {
		return false
	}
	return r.Type == "assistant" && m.Time.Completed == 0 || r.Type == "compaction" && m.Status == "running"
}

func (s openCodeMessages) end() (int64, error) {
	rows, err := s.query(s.path, "select json_array(coalesce(max(seq) + 1, 0)) from session_message where session_id = "+sqlText(s.session))
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	var end int64
	err = json.Unmarshal([]byte(rows[0]), &[]any{&end})
	return end * rowSpan, err
}

func (s openCodeMessages) stamp() (stamp, error) { return fileStamp(s.path) }

func (s openCodeMessages) span() int64 { return 50 * rowSpan }

func openCodeThread(file File, query SQLite) (Thread, error) {
	thread := Thread{ID: file.Session, Class: Unknown}
	rows, err := query(file.Path, "select json_array(count(*)) from pragma_table_info('session_v2')")
	if err != nil {
		return thread, err
	}
	// Older databases do not have this table.
	if len(rows) == 0 || rows[0] == "[0]" {
		return thread, nil
	}
	rows, err = query(file.Path, "select json_array(coalesce(parent_id, ''), coalesce(fork_session_id, ''), coalesce(agent, ''), coalesce(title, ''), directory) from session_v2 where id = "+sqlText(file.Session))
	if err != nil || len(rows) == 0 {
		return thread, err
	}
	thread.Class = Main
	var agent string
	err = json.Unmarshal([]byte(rows[0]), &[]any{&thread.Parent, &thread.ForkedFrom, &agent, &thread.Title, &thread.Dir})
	if thread.Parent != "" {
		thread.Class, thread.Session, thread.AgentType = Subagent, thread.Parent, agent
	}
	return thread, err
}

type openCodeMessage struct {
	Text    string `json:"text"`
	Content []struct {
		Type  string `json:"type"`
		Text  string `json:"text"`
		ID    string `json:"id"`
		Name  string `json:"name"`
		State struct {
			Status   string          `json:"status"`
			Input    json.RawMessage `json:"input"`
			Content  json.RawMessage `json:"content"`
			Error    openCodeError   `json:"error"`
			Metadata json.RawMessage `json:"metadata"`
		} `json:"state"`
	} `json:"content"`
	Finish string        `json:"finish"`
	Error  openCodeError `json:"error"`
	Model  struct {
		ID         string `json:"id"`
		ProviderID string `json:"providerID"`
	} `json:"model"`
	Time struct {
		Created   int64 `json:"created"`
		Completed int64 `json:"completed"`
	} `json:"time"`
	Tokens *openCodeTokens `json:"tokens"`
	// These are a compaction's.
	Status  string `json:"status"`
	Reason  string `json:"reason"`
	Summary string `json:"summary"`
}

type openCodeError struct {
	Message string `json:"message"`
}

type openCodeTokens struct {
	Input     int `json:"input"`
	Output    int `json:"output"`
	Reasoning int `json:"reasoning"`
	Cache     struct {
		Read  int `json:"read"`
		Write int `json:"write"`
	} `json:"cache"`
}

// usage is a message's totals.
func (m openCodeMessage) usage(id string) *Usage {
	usage := &Usage{
		ID: id, Model: m.Model.ID, Provider: m.Model.ProviderID, Routed: routed(m.Model.ProviderID, m.Model.ID),
		Started: millis(m.Time.Created), Stop: stopReason(m.Finish),
	}
	if t := m.Tokens; t != nil {
		usage.InputTokens, usage.OutputTokens, usage.ReasoningTokens = t.Input, t.Output, t.Reasoning
		usage.CacheReadTokens, usage.CacheWriteTokens = t.Cache.Read, t.Cache.Write
	}
	return usage
}

type openCodeDecoder struct{ thread *Thread }

func (d *openCodeDecoder) ready() bool    { return true }
func (d *openCodeDecoder) clone() decoder { return d }

func (d *openCodeDecoder) decode(at row) []Event {
	var r openCodeRow
	var m openCodeMessage
	if json.Unmarshal(at.data, &r) != nil || json.Unmarshal([]byte(r.Data), &m) != nil {
		return nil
	}
	when := millis(m.Time.Created)
	switch r.Type {
	case "user":
		if m.Text == "" {
			return nil
		}
		event := message(when, FromUser, "user", m.Text)
		if d.thread.Class == Subagent {
			// The agent that started a subagent writes its prompts.
			event.From, event.Agent = FromAgent, d.thread.Parent
		}
		return []Event{event, status(when, Working)}
	case "synthetic":
		if m.Text == "" {
			return nil
		}
		return []Event{message(when, FromHarness, "user", m.Text)}
	case "idle":
		var events []Event
		if m.Error.Message != "" {
			events = append(events, Event{Kind: KindError, Time: when, Text: m.Error.Message})
		}
		return append(events, status(when, Idle))
	case "compaction":
		return d.compaction(at, r, m, when)
	case "assistant":
		return d.assistant(at, r, m, when)
	}
	return nil
}

func (d *openCodeDecoder) compaction(at row, r openCodeRow, m openCodeMessage, when time.Time) []Event {
	if at.open {
		return nil
	}
	if m.Status != "completed" {
		return []Event{{Kind: KindError, Class: Compaction, Time: when, Text: m.Error.Message}}
	}
	event := Event{Kind: KindCompaction, Class: Compaction, Time: when, Trigger: m.Reason, Text: m.Summary, Context: []Event{message(when, FromHarness, "user", m.Summary)}}
	if m.Tokens != nil {
		event.Usage = m.usage(r.ID)
	}
	return []Event{event}
}

func (d *openCodeDecoder) assistant(at row, r openCodeRow, m openCodeMessage, when time.Time) []Event {
	done := firstTime(millis(m.Time.Completed), when)
	var events, results []Event
	for _, part := range m.Content {
		event := Event{Time: when, Response: r.ID}
		switch {
		case part.Type == "reasoning":
			event.Kind, event.Text, event.Hidden = KindReasoning, part.Text, part.Text == ""
		case part.Type == "text" && part.Text != "":
			event.Kind, event.From, event.Role, event.Text = KindMessage, FromSelf, "assistant", part.Text
		case part.Type == "tool":
			event.Kind, event.Call, event.Tool, event.ToolKind, event.Input = KindToolCall, part.ID, part.Name, "function", part.State.Input
			var about struct {
				SessionID string `json:"sessionID"` // of a subagent
				Exit      int    `json:"exit"`      // of a command
			}
			_ = json.Unmarshal(part.State.Metadata, &about)
			results = append(results, Event{
				Kind: KindToolResult, Time: done, Call: part.ID, ToolKind: "function", Text: contentText(part.State.Content),
				Failed: part.State.Status == "error" || about.Exit != 0, Error: part.State.Error.Message, Agent: about.SessionID,
				Running: at.open && part.State.Status != "completed" && part.State.Status != "error",
			})
		default:
			continue
		}
		events = append(events, event)
	}
	if m.Error.Message != "" {
		events = append(events, Event{Kind: KindError, Time: done, Response: r.ID, Text: m.Error.Message})
	}
	events = append(events, Event{Kind: KindUsage, Time: done, Response: r.ID, Usage: m.usage(r.ID)})
	return append(events, results...)
}
