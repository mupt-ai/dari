package transcripts

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Codex writes a rollout: the model's input and output items in order, with a
// usage record after each response. A rollout from before those records has
// only the token counts its interface showed.

type codexLine struct {
	Type      string          `json:"type"`
	Timestamp time.Time       `json:"timestamp"`
	Payload   json.RawMessage `json:"payload"`
	Metadata  struct {
		CompactionOutput bool `json:"compaction_output"`
	} `json:"metadata"`
}

type codexUsage struct {
	Input      int `json:"input_tokens"`
	Cached     int `json:"cached_input_tokens"`
	CacheWrite int `json:"cache_write_input_tokens"`
	Output     int `json:"output_tokens"`
	Reasoning  int `json:"reasoning_output_tokens"`
}

type codexPayload struct {
	Type       string          `json:"type"`
	ID         string          `json:"id"`
	Model      string          `json:"model"`
	Role       string          `json:"role"`
	Content    json.RawMessage `json:"content"`
	Summary    json.RawMessage `json:"summary"`
	CallID     string          `json:"call_id"`
	Name       string          `json:"name"`
	Namespace  string          `json:"namespace"`
	Arguments  json.RawMessage `json:"arguments"`
	Input      string          `json:"input"`
	Action     json.RawMessage `json:"action"`
	Output     json.RawMessage `json:"output"`
	ResponseID string          `json:"response_id"`
	Usage      *codexUsage     `json:"usage"`
	Info       *struct {
		Last *codexUsage `json:"last_token_usage"`
	} `json:"info"`
	Message            string            `json:"message"`
	ReplacementHistory []json.RawMessage `json:"replacement_history"`
	Passthrough        struct {
		ItemKinds []string `json:"content_item_kinds"`
	} `json:"internal_chat_message_metadata_passthrough"`
}

type codexMeta struct {
	ID         string          `json:"id"`
	Provider   string          `json:"model_provider"`
	Cwd        string          `json:"cwd"`
	SessionID  string          `json:"session_id"`
	ParentID   string          `json:"parent_thread_id"`
	ForkedFrom string          `json:"forked_from_id"`
	Nickname   string          `json:"agent_nickname"`
	Role       string          `json:"agent_role"`
	Source     json.RawMessage `json:"source"`
}

func codexThread(src source) (Thread, error) {
	var meta codexMeta
	err := src.rows(0, func(at row) bool {
		var line codexLine
		if json.Unmarshal(at.data, &line) == nil && line.Type == "session_meta" {
			_ = json.Unmarshal(line.Payload, &meta)
		}
		return meta.ID == ""
	})
	if err != nil || meta.ID == "" {
		return Thread{}, err
	}
	thread := Thread{ID: meta.ID, Session: meta.SessionID, ForkedFrom: meta.ForkedFrom, Parent: meta.ParentID, Dir: meta.Cwd, Class: Main, provider: meta.Provider}
	// The source is a word for a person's thread, or says which kind of
	// subagent this is.
	var source struct {
		Subagent json.RawMessage `json:"subagent"`
	}
	_ = json.Unmarshal(meta.Source, &source)
	if source.Subagent == nil {
		if len(meta.Source) == 0 && meta.ParentID == "" {
			thread.Class = Unknown
		}
		return thread, nil
	}
	thread.Class, thread.Title, thread.AgentType = Subagent, meta.Nickname, meta.Role
	var kind string
	var spawn struct {
		Spawn struct {
			Parent string `json:"parent_thread_id"`
		} `json:"thread_spawn"`
	}
	if json.Unmarshal(source.Subagent, &kind) == nil {
		switch kind {
		case "compact":
			thread.Class = Compaction
		case "memory_consolidation":
			thread.Class = Auxiliary
		}
		if thread.AgentType == "" {
			thread.AgentType = kind
		}
	} else if json.Unmarshal(source.Subagent, &spawn) == nil && thread.Parent == "" {
		thread.Parent = spawn.Spawn.Parent
	}
	return thread, nil
}

type codexDecoder struct {
	thread  *Thread
	warm    bool
	turn    bool // a turn's settings were read
	model   string
	records bool      // this turn has usage records, so its token counts repeat them
	spawns  []string  // calls that are starting a subagent
	asked   time.Time // the last item, which is what a response answers
	open    codexResponse
}

// codexResponse is the response being read. Nothing on its items names it, so
// it goes by the row its first one is on.
type codexResponse struct {
	key     string
	ended   bool // an input item followed it, though its usage may still come
	tools   bool
	class   Class
	started time.Time
}

func (d *codexDecoder) ready() bool { return d.warm }

func (d *codexDecoder) clone() decoder {
	c := *d
	c.spawns = slices.Clone(d.spawns)
	return &c
}

func (d *codexDecoder) decode(at row) []Event {
	var line codexLine
	var p codexPayload
	if json.Unmarshal(at.data, &line) != nil || json.Unmarshal(line.Payload, &p) != nil {
		return nil
	}
	when := line.Timestamp
	switch line.Type {
	case "turn_context":
		d.model, d.turn, d.records, d.open = p.Model, true, false, codexResponse{}
	case "compacted":
		event := Event{Kind: KindCompaction, Class: Compaction, Time: when, Text: p.Message}
		for _, raw := range p.ReplacementHistory {
			var item codexPayload
			if json.Unmarshal(raw, &item) == nil {
				if next, _, ok := d.item(item, when); ok {
					event.Context = append(event.Context, next)
				}
			}
		}
		if len(p.ReplacementHistory) == 0 && p.Message != "" {
			event.Context = []Event{message(when, FromHarness, "user", p.Message)}
		}
		d.open = codexResponse{}
		return []Event{event}
	case "response_item":
		return d.responseItem(at, line, p)
	case "token_usage_record":
		d.records = true
		return d.usage(p.Usage, p.ResponseID, firstText(p.Model, d.model), when)
	case "event_msg":
		switch p.Type {
		case "token_count":
			// It also repeats when nothing was asked of the model.
			if !d.records && p.Info != nil && d.open.key != "" {
				events := d.usage(p.Info.Last, "", d.model, when)
				for _, event := range events {
					event.Usage.Counted = true
				}
				return events
			}
		case "task_started", "turn_started":
			return []Event{status(when, Working)}
		case "task_complete", "turn_complete", "turn_aborted", "task_aborted":
			var ended struct {
				Error struct {
					Message string `json:"message"`
				} `json:"error"`
			}
			if json.Unmarshal(line.Payload, &ended) == nil && ended.Error.Message != "" {
				return []Event{{Kind: KindError, Time: when, Text: ended.Error.Message}, status(when, Idle)}
			}
			return []Event{status(when, Idle)}
		case "exec_approval_request", "apply_patch_approval_request", "request_user_input", "elicitation_request":
			return []Event{status(when, Blocked)}
		case "error":
			return []Event{{Kind: KindError, Time: when, Text: p.Message}}
		}
	}
	return nil
}

func (d *codexDecoder) responseItem(at row, line codexLine, p codexPayload) []Event {
	event, output, ok := d.item(p, line.Timestamp)
	if !ok {
		return nil
	}
	switch {
	case output && (d.open.key == "" || d.open.ended):
		d.open = codexResponse{key: "row:" + strconv.FormatInt(at.pos, 10), started: firstTime(d.asked, line.Timestamp)}
		if line.Metadata.CompactionOutput {
			d.open.class = Compaction
		}
	case !output && d.open.key != "":
		d.open.ended = true
	}
	if output {
		event.Response, event.Class = d.open.key, d.open.class
		d.open.tools = d.open.tools || (event.Kind == KindToolCall && event.ToolKind != "hosted")
	}
	if !event.Hidden && event.ToolKind != "hosted" {
		d.asked = line.Timestamp
	}
	d.warm = d.warm || (d.turn && !output)
	return []Event{event}
}

// usage ends the response being read.
func (d *codexDecoder) usage(used *codexUsage, id, model string, when time.Time) []Event {
	if used == nil {
		return nil
	}
	open := d.open
	d.open = codexResponse{}
	stop := StopEnd
	if open.tools {
		stop = StopTools
	}
	return []Event{{Kind: KindUsage, Time: when, Class: open.class, Response: open.key, Usage: &Usage{
		ID: id, Model: model, Provider: d.thread.provider, Routed: routed(d.thread.provider, model), Started: firstTime(open.started, d.asked, when), Stop: stop,
		InputTokens: max(0, used.Input-used.Cached-used.CacheWrite), OutputTokens: used.Output, ReasoningTokens: used.Reasoning,
		CacheReadTokens: used.Cached, CacheWriteTokens: used.CacheWrite,
	}}}
}

// item reads a response item, and whether the model wrote it.
func (d *codexDecoder) item(p codexPayload, when time.Time) (event Event, output, ok bool) {
	event = Event{Time: when, Call: p.CallID, Tool: p.Name, Namespace: p.Namespace}
	switch p.Type {
	case "message":
		text := contentText(p.Content)
		if text == "" {
			return event, false, false
		}
		event = message(when, d.sender(p, text), p.Role, text)
		if event.From == FromAgent {
			event.Agent = d.thread.Parent
		}
		return event, p.Role == "assistant", true
	case "reasoning":
		event.Kind = KindReasoning
		if event.Text = contentText(p.Summary); event.Text != "" {
			event.Summary = true
		} else if event.Text = contentText(p.Content); event.Text == "" {
			event.Hidden = true
		}
		return event, true, true
	case "function_call":
		event.Kind, event.ToolKind, event.Input = KindToolCall, "function", jsonInput(rawText(p.Arguments))
		if p.Name == "spawn_agent" {
			d.spawns = append(d.spawns, p.CallID)
		}
		return event, true, true
	case "custom_tool_call":
		event.Kind, event.ToolKind, event.Input = KindToolCall, "custom", quoted(p.Input)
		return event, true, true
	case "function_call_output", "custom_tool_call_output":
		event.Kind, event.ToolKind = KindToolResult, "function"
		if p.Type == "custom_tool_call_output" {
			event.ToolKind = "custom"
		}
		event.Text = contentText(p.Output)
		event.Failed = codexFailed(event.Text)
		if i := slices.Index(d.spawns, p.CallID); i >= 0 {
			d.spawns = slices.Delete(slices.Clone(d.spawns), i, i+1)
			var spawned struct {
				AgentID string `json:"agent_id"`
			}
			_ = json.Unmarshal([]byte(event.Text), &spawned)
			event.Agent = spawned.AgentID
		}
		return event, false, true
	case "web_search_call", "image_generation_call", "tool_search_call":
		event.Kind, event.ToolKind, event.Tool = KindToolCall, "hosted", strings.TrimSuffix(p.Type, "_call")
		event.Call, event.Input = firstText(p.CallID, p.ID), p.Action
		if p.Type == "tool_search_call" {
			event.Input = p.Arguments
		}
		return event, true, true
	}
	return event, false, false
}

// sender is who wrote a message. Codex adds its own context as the user's.
func (d *codexDecoder) sender(p codexPayload, text string) Sender {
	switch p.Role {
	case "assistant":
		return FromSelf
	case "user":
	default:
		return FromHarness
	}
	if kinds := p.Passthrough.ItemKinds; len(kinds) > 0 {
		if !slices.ContainsFunc(kinds, func(kind string) bool { return strings.HasPrefix(kind, "user.") }) {
			return FromHarness
		}
	} else {
		for _, prefix := range []string{"# AGENTS.md", "<environment_context>", "<user_instructions>", "<permissions", "<INSTRUCTIONS>", "<turn_aborted>", "<codex_internal_context"} {
			if strings.HasPrefix(strings.TrimSpace(text), prefix) {
				return FromHarness
			}
		}
	}
	// The agent that started a subagent writes its prompts.
	if d.thread.Class == Subagent {
		return FromAgent
	}
	return FromUser
}

// codexFailed reads the exit code a command's output opens with.
func codexFailed(output string) bool {
	head, _, ok := strings.Cut(output, "Output:\n")
	if !ok {
		return false
	}
	for line := range strings.Lines(head) {
		for _, prefix := range []string{"Process exited with code ", "Exit code: "} {
			if code, exited := strings.CutPrefix(line, prefix); exited {
				return strings.TrimSpace(code) != "0"
			}
		}
	}
	return false
}

// rawText is arguments that are a JSON string of text, or JSON itself.
func rawText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	return string(raw)
}

func firstText(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
