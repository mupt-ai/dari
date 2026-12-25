package opencode

import (
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/cli/agents/tracetest"
	"github.com/mupt-ai/dari/transcripts"
)

// sessions.sql holds made-up sessions in the shape OpenCode writes. It has no
// table of sessions, as in older versions.
func TestReadOpenCodeSessions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode.db")
	tracetest.OpenCodeDB(t, path, filepath.Join("testdata", "sessions.sql"))
	var sessions []agents.Session
	err := agents.Sessions(transcripts.OpenCode, path, time.Time{}, func(session agents.Session) error {
		sessions = append(sessions, session)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(sessions) != 2 {
		t.Fatalf("sessions = %d, want 2", len(sessions))
	}
	first := sessions[0]
	// A tool's result is stored on its call and follows the response.
	wantItems := []string{"user:count the tests", "reasoning", "call:call_1", "result:call_1=12 matches", "assistant:Twelve."}
	if got := tracetest.Summaries(first.Items); !reflect.DeepEqual(got, wantItems) {
		t.Errorf("items = %q\n want %q", got, wantItems)
	}
	// msg_4 was routed by Dari.
	wantTurns := []agents.Turn{{
		RequestID: agents.RequestID("opencode", "ses_1", "msg_2"), InputItems: 1, OutputItems: 2,
		Model: "pulse-alpha", Provider: "opencode",
		ReceivedAt: time.UnixMilli(1772413201000).UTC(), CompletedAt: time.UnixMilli(1772413203000).UTC(),
		StopReason: "tool_use",
		Usage:      agents.Usage{InputTokens: 20, OutputTokens: 4, CacheReadTokens: 50, CacheWriteTokens: 5},
	}}
	if !reflect.DeepEqual(first.Turns, wantTurns) {
		t.Errorf("turns = %+v\n want %+v", first.Turns, wantTurns)
	}
	if second := sessions[1]; second.SessionID != "ses_2" || second.Turns[0].Model != "openai/gpt-5.5" {
		t.Errorf("second session = %+v", second)
	}
}
