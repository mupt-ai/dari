package agents

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/mupt-ai/dari/transcripts"
)

// Sessions reads a harness's sessions under root with model calls at or after
// since, for `dari traces import`.
func Sessions(harness transcripts.Harness, root string, since time.Time, visit func(Session) error) error {
	files, err := transcripts.List(harness, root, transcripts.Options{})
	if err != nil {
		return err
	}
	for _, file := range files {
		if file.Modified.Before(since) {
			continue
		}
		sessions, err := ReadTranscript(file, since)
		if err != nil {
			return fmt.Errorf("read %s: %w", file.Path, err)
		}
		for _, session := range sessions {
			if err := visit(session); err != nil {
				return err
			}
		}
	}
	return nil
}

// A Session is one context window of a local agent session: the
// conversation in order, as the gateway's interaction items, and the model
// calls made in it. A session that was compacted is several of them, and a
// subagent's thread is its own, under its parent's session ID.
type Session struct {
	Agent     string `json:"agent"`
	SessionID string `json:"session_id"`
	AgentID   string `json:"agent_id,omitempty"`
	Items     []Item `json:"items"`
	Turns     []Turn `json:"turns"`
}

// A Turn is one model call: the first InputItems items were its
// request, and the OutputItems after them its response.
type Turn struct {
	RequestID   string    `json:"request_id"`
	InputItems  int       `json:"input_items"`
	OutputItems int       `json:"output_items"`
	Model       string    `json:"model"`
	Provider    string    `json:"provider"`
	ReceivedAt  time.Time `json:"received_at"`
	CompletedAt time.Time `json:"completed_at"`
	StopReason  string    `json:"stop_reason"`
	Usage       Usage     `json:"usage"`
}

// Input tokens exclude cache reads and writes.
type Usage struct {
	InputTokens      int `json:"input_tokens"`
	OutputTokens     int `json:"output_tokens"`
	CacheReadTokens  int `json:"cache_read_tokens"`
	CacheWriteTokens int `json:"cache_write_tokens"`
}

type Item = map[string]any

func MessageItem(role, text string) Item {
	return Item{
		"type":         "message",
		"role":         role,
		"content":      []Item{{"type": "text", "text": text}},
		"contentShape": "string",
	}
}

func ReasoningItem(text string) Item {
	return Item{"type": "reasoning", "summary": []string{}, "content": []string{text}}
}

func ToolCallItem(kind, callID, name string, input any) Item {
	return Item{"type": "tool_call", "callId": callID, "kind": kind, "name": name, "input": input}
}

func ToolResultItem(kind, callID, output string) Item {
	return Item{"type": "tool_result", "callId": callID, "kind": kind, "output": output, "outputShape": "string"}
}

// RequestID names a model call the same way on every run, so importing
// a session again stores nothing twice.
func RequestID(agent, sessionID, entryID string) string {
	sum := sha256.Sum256([]byte(agent + "\x00" + sessionID + "\x00" + entryID))
	return "imp_" + hex.EncodeToString(sum[:16])
}

// catalogModel names a model the way Dari's catalog does, under its owner.
func catalogModel(provider, model string) string {
	switch {
	case model == "" || strings.Contains(model, "/"):
		return model
	case provider == "anthropic":
		return "anthropic/" + model
	case strings.HasPrefix(provider, "openai"):
		return "openai/" + model
	}
	return model
}

// ReadTranscript reads a transcript's context windows: what was sent to the
// model and came back, without the calls Dari routed or made before since.
func ReadTranscript(file transcripts.File, since time.Time) ([]Session, error) {
	reader, err := transcripts.Open(file, transcripts.Options{})
	if err != nil {
		return nil, err
	}
	thread := reader.Thread()
	if thread.ID == "" {
		return nil, nil
	}
	b := builder{harness: file.Harness, since: since, session: Session{Agent: string(file.Harness), SessionID: thread.ID}}
	if file.Harness == transcripts.Claude {
		b.session.SessionID = thread.Session
		if thread.ID != thread.Session {
			b.session.AgentID = thread.ID
		}
	}
	for {
		event, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		b.add(event)
	}
	unfinished, err := reader.Unfinished()
	if err != nil {
		return nil, err
	}
	for _, event := range unfinished {
		b.add(event)
	}
	windows := b.finish()
	if file.Harness == transcripts.Codex {
		return nameCodexCalls(file.Path, windows, b.records)
	}
	return finished(windows), nil
}

// builder collects a session's context windows from its events.
type builder struct {
	harness transcripts.Harness
	since   time.Time
	session Session
	calls   []call
	done    []window
	// The response being read: where its items end, and its place in calls, or
	// -1 before its usage.
	response   string
	start, end int
	call       int
	records    bool // the rollout has Codex usage records
}

// A call is a model call, and what is needed to name it.
type call struct {
	Turn
	entryID string
	seq     int64
	counted bool // from a Codex token count
}

type window struct {
	Session
	calls []call
}

func (b *builder) add(event transcripts.Event) {
	switch event.Kind {
	case transcripts.KindCompaction:
		// OpenCode's are not split yet: its sessions import as one window.
		if b.harness == transcripts.OpenCode {
			return
		}
		b.compact()
		for _, item := range event.Context {
			if item, ok := b.item(item); ok {
				b.session.Items = append(b.session.Items, item)
			}
		}
		return
	case transcripts.KindUsage:
		b.usage(event)
		return
	}
	item, ok := b.item(event)
	if event.Response == "" {
		if ok {
			b.session.Items = append(b.session.Items, item)
		}
		return
	}
	b.open(event.Response)
	if ok {
		// A tool can finish before the response's later blocks are written;
		// those blocks still belong before its result.
		b.session.Items = slices.Insert(b.session.Items, b.end, item)
		b.end++
	}
	if b.call >= 0 {
		b.calls[b.call].OutputItems = b.end - b.start
		b.calls[b.call].CompletedAt = event.Time
	}
}

func (b *builder) open(response string) {
	if b.response != response {
		b.response, b.start, b.end, b.call = response, len(b.session.Items), len(b.session.Items), -1
	}
}

// usage records a model call, unless Dari routed it, it is older than since, or
// its transcript does not say when it was made.
func (b *builder) usage(event transcripts.Event) {
	used := event.Usage
	b.records = b.records || (b.harness == transcripts.Codex && !used.Counted)
	if event.Response == "" {
		return
	}
	b.open(event.Response)
	switch b.harness {
	case transcripts.Codex:
		// A response with nothing to show for it is not a call to import.
		if b.end == b.start {
			return
		}
	case transcripts.Pi:
		// Neither is one that failed or was interrupted.
		if used.Stop == transcripts.StopError || used.Stop == transcripts.StopAborted {
			return
		}
	}
	if used.Routed || used.Started.IsZero() || used.Started.Before(b.since) {
		return
	}
	provider, completed := used.Provider, event.Time
	switch b.harness {
	case transcripts.Claude:
		provider = "anthropic"
	case transcripts.Codex:
		provider = "openai"
	}
	if completed.Before(used.Started) && b.harness != transcripts.Claude {
		completed = used.Started
	}
	if b.call < 0 {
		b.call = len(b.calls)
		b.calls = append(b.calls, call{entryID: used.ID, seq: event.Seq, counted: used.Counted, Turn: Turn{InputItems: b.start, ReceivedAt: used.Started}})
	}
	turn := &b.calls[b.call]
	turn.OutputItems = b.end - b.start
	turn.Model, turn.Provider = catalogModel(provider, used.Model), provider
	turn.CompletedAt = completed
	turn.StopReason = "stop"
	if used.Stop == transcripts.StopTools || used.Stop == transcripts.StopLength {
		turn.StopReason = string(used.Stop)
	}
	turn.Usage = Usage{InputTokens: used.InputTokens, OutputTokens: used.OutputTokens, CacheReadTokens: used.CacheReadTokens, CacheWriteTokens: used.CacheWriteTokens}
}

// item is an event as the gateway's interaction item, for the events Activity
// shows.
func (b *builder) item(event transcripts.Event) (Item, bool) {
	if event.Queued || event.ToolKind == "hosted" {
		return nil, false
	}
	switch event.Kind {
	case transcripts.KindMessage:
		return MessageItem(event.Role, event.Text), true
	case transcripts.KindReasoning:
		if event.Hidden || (b.harness == transcripts.Codex && !event.Summary) {
			return nil, false
		}
		if event.Summary {
			return Item{"type": "reasoning", "summary": []string{event.Text}, "content": []string{}}, true
		}
		return ReasoningItem(event.Text), true
	case transcripts.KindToolCall:
		item := ToolCallItem(event.ToolKind, event.Call, event.Tool, b.input(event.Input))
		if event.Namespace != "" {
			item["namespace"] = event.Namespace
		}
		return item, true
	case transcripts.KindToolResult:
		return ToolResultItem(event.ToolKind, event.Call, event.Text), true
	}
	return nil, false
}

// input is a tool call's arguments, which Codex sends as text.
func (b *builder) input(raw json.RawMessage) any {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	if _, text := value.(string); b.harness == transcripts.Codex && !text {
		return string(raw)
	}
	return value
}

// compact starts a new context window: the agent replaced its history.
func (b *builder) compact() {
	b.done = append(b.done, window{b.session, b.calls})
	b.session.Items, b.calls = nil, nil
	b.response, b.start, b.end, b.call = "", 0, 0, -1
}

func (b *builder) finish() []window {
	b.compact()
	return b.done
}

// finished names each window's calls and leaves out the windows with none.
func finished(windows []window) []Session {
	var sessions []Session
	for _, w := range windows {
		for _, c := range w.calls {
			c.RequestID = RequestID(w.Agent, w.SessionID, c.entryID)
			w.Turns = append(w.Turns, c.Turn)
		}
		if len(w.Turns) > 0 {
			sessions = append(sessions, w.Session)
		}
	}
	return sessions
}

// nameCodexCalls names a rollout's calls. One with no response ID goes by the
// number of the line its usage is on. A rollout that has usage records may
// begin with older calls that have only a token count, and those are left out.
func nameCodexCalls(path string, windows []window, records bool) ([]Session, error) {
	var unnamed []int64
	for i := range windows {
		windows[i].calls = slices.DeleteFunc(windows[i].calls, func(c call) bool { return c.counted && records })
		for _, c := range windows[i].calls {
			if c.entryID == "" {
				unnamed = append(unnamed, c.seq)
			}
		}
	}
	if len(unnamed) > 0 {
		numbers, err := transcripts.LineNumbers(path, unnamed)
		if err != nil {
			return nil, err
		}
		for i := range windows {
			for j := range windows[i].calls {
				if c := &windows[i].calls[j]; c.entryID == "" {
					c.entryID = "line:" + strconv.Itoa(numbers[c.seq])
				}
			}
		}
	}
	return finished(windows), nil
}
