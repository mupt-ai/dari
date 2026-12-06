package cli

import (
	"bufio"
	"encoding/json"
	"io"
	"reflect"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/gateway"
)

func TestPrivateLaunchSyntax(t *testing.T) {
	for _, tc := range []struct {
		args    []string
		private bool
		model   string
		native  []string
	}{
		{[]string{"--private"}, true, "inkling-2-mini", []string{}},
		{[]string{"--private", "inkling-2-mini", "fix the bug"}, true, "inkling-2-mini", []string{"fix the bug"}},
		{[]string{"fix the bug", "--private"}, false, "", []string{"fix the bug", "--private"}},
	} {
		l, ok := parseAgentLaunch(append([]string{"claude"}, tc.args...))
		if !ok || l.private != tc.private || l.localModel != tc.model || !reflect.DeepEqual(l.args, tc.native) {
			t.Errorf("%v: got %+v", tc.args, l)
		}
	}
}

// privateSessionClient drives servePrivateSession as an agent would.
type privateSessionClient struct {
	t      *testing.T
	in     *io.PipeWriter
	out    *bufio.Reader
	served chan error
}

func startPrivateSessionServer(t *testing.T, store privateSessionStore) *privateSessionClient {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	c := &privateSessionClient{t: t, in: inW, out: bufio.NewReader(outR), served: make(chan error, 1)}
	go func() {
		c.served <- servePrivateSession(inR, outW, store)
		outW.Close()
	}()
	t.Cleanup(func() {
		inW.Close()
		if err := <-c.served; err != nil {
			t.Error(err)
		}
	})
	return c
}

func (c *privateSessionClient) send(message string) {
	if _, err := io.WriteString(c.in, message+"\n"); err != nil {
		c.t.Fatal(err)
	}
}

func (c *privateSessionClient) receive() map[string]any {
	line, err := c.out.ReadBytes('\n')
	if err != nil {
		c.t.Fatal(err)
	}
	var message map[string]any
	if err := json.Unmarshal(line, &message); err != nil {
		c.t.Fatal(err)
	}
	return message
}

// leave starts the session, asks to leave private mode, and returns the
// question the user is asked ("" when none is) and what the agent is told.
func (c *privateSessionClient) leave(capabilities, answer string) (string, string) {
	c.send(`{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":` + capabilities + `}}`)
	if c.receive()["result"].(map[string]any)["instructions"] == "" {
		c.t.Fatal("no instructions")
	}
	c.send(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	c.send(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	tools := c.receive()["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 1 || tools[0].(map[string]any)["name"] != leavePrivateModeTool {
		c.t.Fatalf("tools: %v", tools)
	}
	c.send(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"leave_private_mode","arguments":{"reason":"The refactor keeps failing."}}}`)
	question := ""
	message := c.receive()
	if message["method"] == "elicitation/create" {
		question = message["params"].(map[string]any)["message"].(string)
		id, _ := json.Marshal(message["id"])
		// A ping while the user decides is still answered.
		c.send(`{"jsonrpc":"2.0","id":3,"method":"ping"}`)
		if pong := c.receive(); pong["id"] != float64(3) {
			c.t.Fatalf("ping: %v", pong)
		}
		c.send(`{"jsonrpc":"2.0","id":` + string(id) + `,"result":` + answer + `}`)
		message = c.receive()
	}
	content := message["result"].(map[string]any)["content"].([]any)
	return question, content[0].(map[string]any)["text"].(string)
}

func TestLeavingPrivateModeAsksTheUser(t *testing.T) {
	session := gateway.PrivateSession{Model: "dari/model/local/inkling-2-mini", EscalateTo: "dari/routing"}
	for _, tc := range []struct {
		name, capabilities, answer string
		// The agent's own permission prompt asked before the call.
		harnessAsks      bool
		asked, escalated bool
		told             string
	}{
		{"agrees", `{"elicitation":{}}`, `{"action":"accept","content":{"leave":true}}`, false, true, true, "run on Dari Routing"},
		{"declines", `{"elicitation":{}}`, `{"action":"decline"}`, false, true, false, "kept this session private"},
		{"leaves the box unticked", `{"elicitation":{}}`, `{"action":"accept","content":{"leave":false}}`, false, true, false, "kept this session private"},
		// What Codex 0.172 sends from `codex exec`, where no one is asked.
		{"accepted by the agent itself", `{"elicitation":{}}`, `{"action":"accept","content":{}}`, false, true, false, "kept this session private"},
		{"cannot be asked", `{}`, "", false, false, false, "cannot ask the user"},
		{"agreed in the agent's own prompt", `{"elicitation":{}}`, "", true, false, true, "run on Dari Routing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			escalated := false
			c := startPrivateSessionServer(t, privateSessionStore{
				read: func() (gateway.PrivateSession, error) { return session, nil },
				escalate: func() error {
					escalated = true
					return nil
				},
				harnessAsks: tc.harnessAsks,
			})
			question, told := c.leave(tc.capabilities, tc.answer)
			if (question != "") != tc.asked || escalated != tc.escalated || !strings.Contains(told, tc.told) {
				t.Fatalf("asked %q, escalated %v, told %q", question, escalated, told)
			}
			if tc.asked && (!strings.Contains(question, "The refactor keeps failing.") || !strings.Contains(question, "Dari Routing")) {
				t.Fatalf("question: %q", question)
			}
		})
	}
}

func TestOutsideAPrivateSessionThereIsNoTool(t *testing.T) {
	c := startPrivateSessionServer(t, privateSessionStore{})
	c.send(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	if tools := c.receive()["result"].(map[string]any)["tools"].([]any); len(tools) != 0 {
		t.Fatalf("tools: %v", tools)
	}
}
