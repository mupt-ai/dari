package transcripts

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"time"
)

// Claude Code writes a line for each block of a message, among many lines that
// are not conversation. The lines of one model response share its message ID.
// A subagent's thread has its own file, under its session's folder.

type claudeLine struct {
	Type             string    `json:"type"`
	Subtype          string    `json:"subtype"`
	SessionID        string    `json:"sessionId"`
	AgentID          string    `json:"agentId"`
	Cwd              string    `json:"cwd"`
	Entrypoint       string    `json:"entrypoint"`
	Timestamp        time.Time `json:"timestamp"`
	IsSidechain      bool      `json:"isSidechain"`
	IsMeta           bool      `json:"isMeta"`
	IsCompactSummary bool      `json:"isCompactSummary"`
	IsAPIError       bool      `json:"isApiErrorMessage"`
	// TurnOrigin is set on the message that starts a turn.
	TurnOrigin string       `json:"turnOrigin"`
	Origin     claudeOrigin `json:"origin"`
	Compact    struct {
		Trigger string `json:"trigger"`
	} `json:"compactMetadata"`
	Attachment    json.RawMessage `json:"attachment"`
	ToolUseResult json.RawMessage `json:"toolUseResult"`
	Message       struct {
		ID         string          `json:"id"`
		Model      string          `json:"model"`
		Content    json.RawMessage `json:"content"`
		StopReason string          `json:"stop_reason"`
		Routing    json.RawMessage `json:"dari_routing"`
		Usage      struct {
			Input      int `json:"input_tokens"`
			Output     int `json:"output_tokens"`
			CacheRead  int `json:"cache_read_input_tokens"`
			CacheWrite int `json:"cache_creation_input_tokens"`
			Details    struct {
				Thinking int `json:"thinking_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
	} `json:"message"`
}

type claudeOrigin struct {
	Kind string `json:"kind"`
	From string `json:"from"`
}

type claudeBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`
}

func claudeThread(path string, src source) (Thread, error) {
	var thread Thread
	err := src.rows(0, func(at row) bool {
		var line claudeLine
		if json.Unmarshal(at.data, &line) != nil || (line.Type != "user" && line.Type != "assistant") || line.SessionID == "" {
			return true
		}
		thread = Thread{ID: line.SessionID, Class: Main, Dir: line.Cwd}
		if line.AgentID != "" {
			thread.ID, thread.Session, thread.Parent, thread.Class = line.AgentID, line.SessionID, line.SessionID, Subagent
		}
		return false
	})
	if err != nil || thread.Class != Subagent {
		return thread, err
	}
	if strings.Contains(filepath.ToSlash(path), "/subagents/workflows/") {
		thread.Class = Workflow
	}
	data, err := os.ReadFile(strings.TrimSuffix(path, ".jsonl") + ".meta.json")
	if errors.Is(err, fs.ErrNotExist) {
		return thread, nil
	}
	if err != nil {
		return thread, err
	}
	var meta struct {
		AgentType   string `json:"agentType"`
		Description string `json:"description"`
		Parent      string `json:"parentAgentId"`
		Finished    bool   `json:"finished"`
	}
	if json.Unmarshal(data, &meta) == nil {
		thread.AgentType, thread.Title, thread.Finished = meta.AgentType, meta.Description, meta.Finished
		if meta.Parent != "" {
			thread.Parent = meta.Parent
		}
	}
	return thread, nil
}

type claudeDecoder struct {
	thread *Thread
	warm   bool
	// The response being read, and the usage last reported for it.
	response string
	usage    Usage
	started  time.Time
	asked    time.Time // the last user line, which is what a response answers
	latest   time.Time // the newest line so far
	trigger  string    // of the compaction whose summary comes next
}

func (d *claudeDecoder) ready() bool { return d.warm }

func (d *claudeDecoder) clone() decoder {
	c := *d
	return &c
}

func (d *claudeDecoder) decode(at row) []Event {
	var line claudeLine
	if json.Unmarshal(at.data, &line) != nil {
		return nil
	}
	if line.Timestamp.After(d.latest) {
		d.latest = line.Timestamp
	}
	switch line.Type {
	case "user", "assistant", "system", "attachment":
	default:
		return nil
	}
	// Older versions also wrote subagents' lines into the session's file.
	if line.IsSidechain != (d.thread.Class != Main) {
		return nil
	}
	switch line.Type {
	case "system":
		switch line.Subtype {
		case "compact_boundary":
			d.trigger = line.Compact.Trigger
		case "turn_duration":
			return []Event{status(line.Timestamp, Idle)}
		}
		return nil
	case "attachment":
		return d.attachment(line)
	case "user":
		return d.user(line)
	}
	return d.assistant(line)
}

// attachment reads a message that arrived during a turn. It is written once
// the agent takes it in, with the time it was sent.
func (d *claudeDecoder) attachment(line claudeLine) []Event {
	var a struct {
		Type   string          `json:"type"`
		Mode   string          `json:"commandMode"`
		Prompt json.RawMessage `json:"prompt"`
		Origin claudeOrigin    `json:"origin"`
		IsMeta bool            `json:"isMeta"`
	}
	if json.Unmarshal(line.Attachment, &a) != nil || a.Type != "queued_command" {
		return nil
	}
	from := FromUser
	switch {
	case a.Origin.Kind == "peer" || a.Origin.Kind == "coordinator":
		from = FromAgent
	case a.Origin.Kind != "human" && (a.IsMeta || a.Mode != "" && a.Mode != "prompt"):
		from = FromHarness
	}
	event := message(d.latest, from, "user", contentText(a.Prompt))
	event.Agent, event.Queued = a.Origin.From, true
	return []Event{event}
}

func (d *claudeDecoder) user(line claudeLine) []Event {
	defer func() { d.asked = line.Timestamp }()
	blocks, text := claudeContent(line.Message.Content)
	var texts []string
	if text != "" {
		texts = append(texts, text)
	}
	var events []Event
	for _, b := range blocks {
		switch b.Type {
		case "tool_result":
			events = append(events, Event{
				Kind: KindToolResult, Time: line.Timestamp, Call: b.ToolUseID, ToolKind: "function",
				Text: contentText(b.Content), Failed: b.IsError, Agent: claudeLaunched(line.ToolUseResult),
			})
		case "text":
			texts = append(texts, b.Text)
		case "image":
			texts = append(texts, "[image]")
		}
	}
	if len(texts) > 0 {
		text = strings.Join(texts, "\n")
		from := d.sender(line, text)
		event := message(line.Timestamp, from, "user", text)
		if from == FromAgent {
			event.Agent = line.Origin.From
			if event.Agent == "" && line.Origin.Kind == "" && line.TurnOrigin == "" {
				event.Agent = d.thread.Parent
			}
		}
		events = append(events, event)
		switch {
		case line.IsCompactSummary:
		case strings.HasPrefix(text, "[Request interrupted by user"):
			events = append(events, status(line.Timestamp, Idle))
		case line.TurnOrigin != "" || from == FromUser || from == FromAgent:
			events = append(events, status(line.Timestamp, Working))
		}
	}
	if line.IsCompactSummary {
		// The conversation starts again from this summary.
		event := Event{Kind: KindCompaction, Class: Compaction, Time: line.Timestamp, Trigger: d.trigger, Text: strings.Join(texts, "\n"), Context: events}
		d.warm = d.warm || d.trigger != ""
		d.response, d.trigger = "", ""
		return []Event{event}
	}
	return events
}

// sender is who wrote a user line. Many are the harness's own.
func (d *claudeDecoder) sender(line claudeLine, text string) Sender {
	switch {
	case line.Origin.Kind == "peer" || line.TurnOrigin == "peer":
		return FromAgent
	case line.IsMeta || line.IsCompactSummary || line.Origin.Kind == "task-notification" || line.TurnOrigin == "task_notification" || line.TurnOrigin == "scheduled":
		return FromHarness
	}
	for _, prefix := range []string{"<local-command", "<command-", "<bash-", "<task-notification", "<system-reminder", "[Request interrupted by user"} {
		if strings.HasPrefix(text, prefix) {
			return FromHarness
		}
	}
	// The agent that started a subagent writes its prompts.
	if d.thread.Class != Main && line.Origin.Kind != "human" {
		return FromAgent
	}
	return FromUser
}

func (d *claudeDecoder) assistant(line claudeLine) []Event {
	m, at := line.Message, line.Timestamp
	// Only an interactive session writes a line for the end of a turn. Any other
	// one, and any subagent, just stops after its last words or an error.
	unmarked := line.Entrypoint != "" && (line.Entrypoint != "cli" || line.IsSidechain)
	if m.Model == "<synthetic>" || m.ID == "" {
		if line.IsAPIError {
			events := []Event{{Kind: KindError, Time: at, Text: contentText(m.Content)}}
			if unmarked {
				events = append(events, status(at, Idle))
			}
			return events
		}
		return nil
	}
	fresh := m.ID != d.response
	if fresh {
		// The one before it was read too, so this one is whole.
		d.warm = d.warm || (d.response != "" && !d.asked.IsZero())
		d.response, d.started = m.ID, firstTime(d.asked, at)
	}
	var events []Event
	blocks, _ := claudeContent(m.Content)
	for _, b := range blocks {
		event := Event{Time: at, Response: m.ID}
		switch b.Type {
		case "thinking", "redacted_thinking":
			event.Kind, event.Text, event.Hidden = KindReasoning, b.Thinking, b.Thinking == ""
		case "text":
			if b.Text == "" {
				continue
			}
			event.Kind, event.From, event.Role, event.Text = KindMessage, FromSelf, "assistant", b.Text
		case "tool_use", "server_tool_use":
			event.Kind, event.Call, event.Tool, event.Input, event.ToolKind = KindToolCall, b.ID, b.Name, b.Input, "function"
			if b.Type == "server_tool_use" {
				event.ToolKind = "hosted"
			}
		case "web_search_tool_result", "web_fetch_tool_result":
			event.Kind, event.Call, event.ToolKind = KindToolResult, b.ToolUseID, "hosted"
		default:
			continue
		}
		events = append(events, event)
	}
	provider := ""
	if m.Routing != nil {
		provider = "dari"
	}
	usage := Usage{
		ID: m.ID, Model: m.Model, Provider: provider, Routed: routed(provider, m.Model), Routing: m.Routing, Started: d.started, Stop: stopReason(m.StopReason),
		InputTokens: m.Usage.Input, OutputTokens: m.Usage.Output, ReasoningTokens: m.Usage.Details.Thinking,
		CacheReadTokens: m.Usage.CacheRead, CacheWriteTokens: m.Usage.CacheWrite,
	}
	// Each line repeats the response's usage, as it was by then.
	if fresh || !reflect.DeepEqual(usage, d.usage) || len(events) == 0 {
		d.usage = usage
		events = append(events, Event{Kind: KindUsage, Time: at, Response: m.ID, Usage: &usage})
	}
	said := slices.ContainsFunc(events, func(event Event) bool { return event.Kind == KindMessage })
	if m.StopReason == "end_turn" && said && unmarked {
		events = append(events, status(at, Idle))
	}
	return events
}

func claudeContent(raw json.RawMessage) (blocks []claudeBlock, text string) {
	if json.Unmarshal(raw, &text) != nil {
		_ = json.Unmarshal(raw, &blocks)
	}
	return blocks, text
}

// claudeLaunched is the subagent a tool's result is about, from the record
// Claude Code keeps beside the result.
func claudeLaunched(result json.RawMessage) string {
	var launched struct {
		AgentID string `json:"agentId"`
	}
	_ = json.Unmarshal(result, &launched)
	return launched.AgentID
}
