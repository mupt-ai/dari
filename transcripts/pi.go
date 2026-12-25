package transcripts

import (
	"encoding/json"
	"time"
)

// Pi writes a line for each message, where an assistant message is one model
// response.

type piLine struct {
	Type      string    `json:"type"`
	ID        string    `json:"id"`
	Cwd       string    `json:"cwd"`
	Timestamp time.Time `json:"timestamp"`
	Summary   string    `json:"summary"`
	Usage     *piUsage  `json:"usage"`
	Message   struct {
		Role         string          `json:"role"`
		Content      json.RawMessage `json:"content"`
		Model        string          `json:"model"`
		Provider     string          `json:"provider"`
		StopReason   string          `json:"stopReason"`
		ErrorMessage string          `json:"errorMessage"`
		Timestamp    int64           `json:"timestamp"`
		ToolCallID   string          `json:"toolCallId"`
		IsError      bool            `json:"isError"`
		Usage        piUsage         `json:"usage"`
	} `json:"message"`
}

type piUsage struct {
	Input      int `json:"input"`
	Output     int `json:"output"`
	CacheRead  int `json:"cacheRead"`
	CacheWrite int `json:"cacheWrite"`
	Reasoning  int `json:"reasoning"`
}

func (u piUsage) usage() Usage {
	return Usage{InputTokens: u.Input, OutputTokens: u.Output, ReasoningTokens: u.Reasoning, CacheReadTokens: u.CacheRead, CacheWriteTokens: u.CacheWrite}
}

func piThread(src source) (Thread, error) {
	var thread Thread
	err := src.rows(0, func(at row) bool {
		var line piLine
		if json.Unmarshal(at.data, &line) == nil && line.Type == "session" {
			thread = Thread{ID: line.ID, Class: Main, Dir: line.Cwd}
		}
		return thread.ID == ""
	})
	return thread, err
}

type piDecoder struct {
	started bool // the line that names the session was read
}

func (d *piDecoder) ready() bool { return true }

func (d *piDecoder) clone() decoder {
	c := *d
	return &c
}

func (d *piDecoder) decode(at row) []Event {
	var line piLine
	if json.Unmarshal(at.data, &line) != nil {
		return nil
	}
	m, when := line.Message, line.Timestamp
	switch {
	case line.Type == "session":
		d.started = true
	case !d.started:
	case line.Type == "compaction":
		event := Event{Kind: KindCompaction, Class: Compaction, Time: when, Text: line.Summary, Context: []Event{message(when, FromHarness, "user", line.Summary)}}
		if line.Usage != nil {
			usage := line.Usage.usage()
			event.Usage = &usage
		}
		return []Event{event}
	case line.Type != "message":
	case m.Role == "user" || m.Role == "system":
		text := contentText(m.Content)
		if text == "" {
			return nil
		}
		if m.Role == "system" {
			return []Event{message(when, FromHarness, m.Role, text)}
		}
		return []Event{message(when, FromUser, m.Role, text), status(when, Working)}
	case m.Role == "toolResult":
		return []Event{{Kind: KindToolResult, Time: when, Call: m.ToolCallID, ToolKind: "function", Text: contentText(m.Content), Failed: m.IsError}}
	case m.Role == "assistant":
		return d.assistant(line)
	}
	return nil
}

func (d *piDecoder) assistant(line piLine) []Event {
	m, when := line.Message, line.Timestamp
	var blocks []struct {
		Type      string          `json:"type"`
		Text      string          `json:"text"`
		Thinking  string          `json:"thinking"`
		ID        string          `json:"id"`
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	_ = json.Unmarshal(m.Content, &blocks)
	var events []Event
	for _, b := range blocks {
		event := Event{Time: when, Response: line.ID}
		switch {
		case b.Type == "thinking":
			event.Kind, event.Text, event.Hidden = KindReasoning, b.Thinking, b.Thinking == ""
		case b.Type == "text" && b.Text != "":
			event.Kind, event.From, event.Role, event.Text = KindMessage, FromSelf, "assistant", b.Text
		case b.Type == "toolCall":
			event.Kind, event.Call, event.Tool, event.ToolKind, event.Input = KindToolCall, b.ID, b.Name, "function", b.Arguments
		default:
			continue
		}
		events = append(events, event)
	}
	if m.ErrorMessage != "" {
		events = append(events, Event{Kind: KindError, Time: when, Response: line.ID, Text: m.ErrorMessage})
	}
	usage := m.Usage.usage()
	usage.ID, usage.Model, usage.Provider, usage.Routed = line.ID, m.Model, m.Provider, routed(m.Provider, m.Model)
	usage.Started, usage.Stop = firstTime(millis(m.Timestamp), when), stopReason(m.StopReason)
	events = append(events, Event{Kind: KindUsage, Time: when, Response: line.ID, Usage: &usage})
	if usage.Stop != "" && usage.Stop != StopTools {
		events = append(events, status(when, Idle))
	}
	return events
}
