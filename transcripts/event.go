package transcripts

import (
	"encoding/json"
	"time"
)

// A Harness is a coding agent whose transcripts this package reads.
type Harness string

const (
	Claude      Harness = "claude"
	Codex       Harness = "codex"
	Antigravity Harness = "agy"
	OpenCode    Harness = "opencode"
	Pi          Harness = "pi"
)

// A Class says which of an agent's work something belongs to, in the terms
// Dari's gateway uses for requests. It is Unknown where a transcript does not say.
type Class string

const (
	Main       Class = "main"
	Subagent   Class = "subagent"
	Workflow   Class = "workflow"
	Auxiliary  Class = "auxiliary"
	Compaction Class = "compaction"
	SideReply  Class = "side_reply"
	Unknown    Class = "unknown"
)

// A Thread is the conversation a transcript holds: a session, or one subagent
// of it. Its fields are empty where the transcript does not say.
type Thread struct {
	Harness Harness `json:"harness"`
	// ID names this thread: the session's ID, or the subagent's own.
	ID string `json:"id"`
	// Session is the session a subagent works for. For any other thread it is ID.
	Session string `json:"session"`
	// Parent is the ID of the thread that started this one.
	Parent string `json:"parent,omitempty"`
	// ForkedFrom is the thread this one began as a copy of.
	ForkedFrom string `json:"forked_from,omitempty"`
	Class      Class  `json:"class"`
	// AgentType is the kind of subagent, such as "Explore".
	AgentType string `json:"agent_type,omitempty"`
	// Title is the thread's name, or what a subagent was asked to do, in brief.
	Title string `json:"title,omitempty"`
	// Dir is the folder the agent works in.
	Dir string `json:"dir,omitempty"`
	// Finished marks a subagent that its harness says is done. Only Claude
	// Code says, and it may say after the reader was opened.
	Finished bool `json:"finished,omitempty"`

	provider string // what serves its model, where the transcript says once
}

// A Kind is what an event is.
type Kind string

const (
	KindMessage    Kind = "message"
	KindReasoning  Kind = "reasoning"
	KindToolCall   Kind = "tool_call"
	KindToolResult Kind = "tool_result"
	KindCompaction Kind = "compaction"
	KindUsage      Kind = "usage"
	KindStatus     Kind = "status"
	KindError      Kind = "error"
)

// A Sender is who a message is from.
type Sender string

const (
	// FromUser is the person using the agent.
	FromUser Sender = "user"
	// FromSelf is the agent itself.
	FromSelf Sender = "self"
	// FromAgent is another agent. Event.Agent is its ID, where known.
	FromAgent Sender = "agent"
	// FromHarness is context the harness added: instructions, reminders,
	// notifications, and the output of commands typed into it.
	FromHarness Sender = "harness"
)

// A Status is what a thread is doing.
type Status string

const (
	Working Status = "working"
	Idle    Status = "idle"
	// Blocked is waiting for a person to answer.
	Blocked Status = "blocked"
)

// An Event is one thing that happened in a thread. Which fields are set
// depends on its Kind.
type Event struct {
	// Seq orders the events of a thread. It grows but skips numbers, and an
	// event has the same one every time it is read.
	Seq  int64     `json:"seq"`
	Kind Kind      `json:"kind"`
	Time time.Time `json:"time"`
	// Class is the thread's, or Compaction for work done to compact it.
	Class Class `json:"class"`
	// Response is the same on the messages, reasoning, tool calls, and usage of
	// one model response.
	Response string `json:"response,omitempty"`

	// Text is a message's text, reasoning, a tool's output, a compaction's
	// summary, or an error. An image is "[image]".
	Text string `json:"text,omitempty"`

	// From says who a message is from. Role is the role the model saw it with:
	// user, assistant, system, or developer.
	From Sender `json:"from,omitempty"`
	Role string `json:"role,omitempty"`
	// Agent is the other agent an event is about: the one that sent a message,
	// or the subagent a tool result is from.
	Agent string `json:"agent,omitempty"`
	// Queued marks a message that arrived while the agent worked and was taken
	// in between two steps.
	Queued bool `json:"queued,omitempty"`

	// Summary marks reasoning that is a summary the provider wrote. Hidden
	// marks reasoning whose text the transcript does not have.
	Summary bool `json:"summary,omitempty"`
	Hidden  bool `json:"hidden,omitempty"`

	// Call joins a tool call to its result.
	Call string `json:"call,omitempty"`
	// Tool is the tool's name, within Namespace when it has one.
	Tool      string `json:"tool,omitempty"`
	Namespace string `json:"namespace,omitempty"`
	// ToolKind is "function" for a tool that takes JSON, "custom" for one that
	// takes free text, and "hosted" for one the model's provider runs.
	ToolKind string `json:"tool_kind,omitempty"`
	// Input is a tool call's arguments: JSON, or a JSON string of free text.
	Input json.RawMessage `json:"input,omitempty"`
	// Failed marks a result the transcript says is a failure, and Error is why,
	// when that is kept apart from the output.
	Failed bool   `json:"failed,omitempty"`
	Error  string `json:"error,omitempty"`
	// Running marks a result that is not finished. Only [Reader.Unfinished]
	// returns one.
	Running bool `json:"running,omitempty"`

	// Trigger is what started a compaction, such as "auto" or "manual".
	Trigger string `json:"trigger,omitempty"`
	// Context is what a compaction replaced the conversation with. Its events
	// have no Seq.
	Context []Event `json:"context,omitempty"`

	// Usage is on usage events, and on a compaction that records its own cost.
	Usage *Usage `json:"usage,omitempty"`

	Status Status `json:"status,omitempty"`
}

// Usage is one model response's totals. A harness may write them again as the
// response grows; the last for a Response counts.
type Usage struct {
	// ID is the response's ID, from the provider where the transcript has it.
	ID string `json:"id,omitempty"`
	// Model and Provider are as the transcript names them.
	Model    string `json:"model,omitempty"`
	Provider string `json:"provider,omitempty"`
	// Routed marks a response Dari served.
	Routed bool `json:"routed,omitempty"`
	// Routing is what Dari said about how it chose the model, where the
	// transcript keeps it. Only Claude Code's does.
	Routing json.RawMessage `json:"routing,omitempty"`
	// Counted marks a Codex total from the token counts its interface showed,
	// which is all that older sessions have.
	Counted bool `json:"counted,omitempty"`
	// Started is when the response was asked for, as near as the transcript says.
	Started time.Time `json:"started,omitzero"`
	Stop    Stop      `json:"stop,omitempty"`
	// InputTokens leaves out cache reads and writes. OutputTokens includes
	// reasoning.
	InputTokens      int `json:"input_tokens"`
	OutputTokens     int `json:"output_tokens"`
	CacheReadTokens  int `json:"cache_read_tokens"`
	CacheWriteTokens int `json:"cache_write_tokens"`
	// ReasoningTokens is 0 where the transcript does not say.
	ReasoningTokens int `json:"reasoning_tokens"`
}

// A Stop is why a response ended.
type Stop string

const (
	StopEnd     Stop = "stop"
	StopTools   Stop = "tool_use"
	StopLength  Stop = "length"
	StopError   Stop = "error"
	StopAborted Stop = "aborted"
)

// stopReason reads each harness's own word for why a response ended.
func stopReason(reason string) Stop {
	switch reason {
	case "":
		return ""
	case "tool_use", "toolUse", "tool-calls":
		return StopTools
	case "max_tokens", "length":
		return StopLength
	case "error":
		return StopError
	case "aborted":
		return StopAborted
	}
	return StopEnd
}

// message is a message event. Role is what the model saw it as.
func message(at time.Time, from Sender, role, text string) Event {
	return Event{Kind: KindMessage, Time: at, From: from, Role: role, Text: text}
}

func status(at time.Time, s Status) Event {
	return Event{Kind: KindStatus, Time: at, Status: s}
}
