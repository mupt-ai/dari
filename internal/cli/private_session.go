package cli

import (
	"bufio"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
)

// A launch with --private runs on the local model alone, through this
// computer's gateway at a path of its own (`/private/<token>`), where nothing
// it sends leaves the computer. Its agent gets one tool, leave_private_mode,
// which asks the user in the agent's own UI; once they agree, the session runs
// on the model the launch would otherwise have started on. Either way it stays
// out of Activity.

const (
	leavePrivateModeTool = "leave_private_mode"
	// leaveField is the box the user ticks to agree.
	leaveField = "leave"
)

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, _ *globalFlags) {
		var harnessAsks, leave bool
		command := &cobra.Command{
			Use:    "private-session [token]",
			Short:  "Serve the tool that asks to leave a private session",
			Hidden: true,
			Args:   cobra.MaximumNArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				token := os.Getenv(agents.PrivateSessionEnv)
				if len(args) == 1 {
					token = args[0]
				}
				// The agent's own UI asked the user already (Pi).
				if leave {
					return gateway.EscalatePrivateSession(token)
				}
				session := privateSessionStore{harnessAsks: harnessAsks}
				// Outside a private session the server has no tool.
				if token != "" {
					session.read = func() (gateway.PrivateSession, error) { return gateway.ReadPrivateSession(token) }
					session.escalate = func() error { return gateway.EscalatePrivateSession(token) }
				}
				return servePrivateSession(cmd.InOrStdin(), cmd.OutOrStdout(), session)
			},
		}
		command.Flags().BoolVar(&harnessAsks, "harness-asks", false, "the agent's tool permission prompt asks the user")
		command.Flags().BoolVar(&leave, "leave", false, "leave private mode now")
		root.AddCommand(command)
	})
}

// startPrivateSession confines the launch to its local model. It returns the
// base URL its agent routes through, the server whose tool asks to leave
// private mode, and what ends the session.
func startPrivateSession(ctx context.Context, launch agentLaunch, key, baseURL string, models agents.Models) (string, agents.PrivateTool, func(), error) {
	if standalone, err := standaloneGateway(); err != nil || standalone != nil {
		return "", agents.PrivateTool{}, nil, cmp.Or(err, errors.New("--private needs this computer's gateway connected to Dari: sign in with `dari auth login`, and leave DARI_GATEWAY_URL unset"))
	}
	executable, err := agents.StatusExecutable()
	if err != nil {
		return "", agents.PrivateTool{}, nil, err
	}
	u, err := url.Parse(baseURL)
	if err != nil {
		return "", agents.PrivateTool{}, nil, err
	}
	var token [16]byte
	rand.Read(token[:])
	id := hex.EncodeToString(token[:])
	unconfined := models
	unconfined.Saved = savedAgentModel(launch.name)
	end, err := gateway.RegisterPrivateSession(id, gateway.PrivateSession{
		Model:      startModel(launch.name, models),
		EscalateTo: startModel(launch.name, unconfined),
	})
	if err != nil {
		return "", agents.PrivateTool{}, nil, err
	}
	u.Path = "/private/" + id + u.Path
	if _, err := routerModels(ctx, u.String(), key, launch.name); err != nil {
		end()
		return "", agents.PrivateTool{}, nil, fmt.Errorf("this computer's gateway did not serve the private session (%v); a gateway started before this version needs `dari gateway restart`", err)
	}
	return u.String(), agents.PrivateTool{Executable: executable, Token: id}, end, nil
}

// privateSessionStore is the session the tool serves; read is nil outside one.
type privateSessionStore struct {
	read     func() (gateway.PrivateSession, error)
	escalate func() error
	// harnessAsks is an agent that cannot show the tool's question (an MCP
	// elicitation), so its own tool permission prompt asks before each call.
	harnessAsks bool
}

const privateSessionInstructions = "This session is private: you run on a small model on this computer, and nothing you send leaves it. " +
	"If the task needs a stronger model than you (you keep failing at it, or it is plainly beyond you), or the user asks for one, " +
	"call " + leavePrivateModeTool + " with a short reason. The user decides; until they agree, carry on with the local model."

var leavePrivateModeSchema = map[string]any{
	"name":        leavePrivateModeTool,
	"title":       "Leave Private Mode",
	"description": "Ask the user to let this session leave private mode and run on their cloud models. Call it only when the task needs a stronger model than you, or the user asks. The user agrees or declines.",
	// Claude Code shows it beside the agent's own tools, not behind its tool
	// search, which a small local model may never think to use.
	"_meta": map[string]any{"anthropic/alwaysLoad": true},
	"inputSchema": map[string]any{
		"type":       "object",
		"properties": map[string]any{"reason": map[string]any{"type": "string", "description": "Why the task needs a stronger model, in a sentence the user reads."}},
		"required":   []string{"reason"},
	},
}

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   json.RawMessage `json:"error,omitempty"`
}

// servePrivateSession serves MCP over stdio (newline-delimited JSON-RPC) until
// the agent closes stdin. Its one tool asks the user with an elicitation,
// which Claude Code and Codex show in their own UI.
func servePrivateSession(in io.Reader, out io.Writer, store privateSessionStore) error {
	reader := bufio.NewReader(in)
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	read := func() (rpcMessage, error) {
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) == 0 && err != nil {
				return rpcMessage{}, err
			}
			var message rpcMessage
			if json.Unmarshal(line, &message) == nil {
				return message, nil
			}
		}
	}
	reply := func(id json.RawMessage, result any) error {
		return encoder.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	fail := func(id json.RawMessage, code int, text string) error {
		return encoder.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": text}})
	}
	// answer serves a request that is not a tool call.
	answer := func(message rpcMessage) error {
		switch message.Method {
		case "ping":
			return reply(message.ID, map[string]any{})
		case "tools/list":
			if store.read == nil {
				return reply(message.ID, map[string]any{"tools": []any{}})
			}
			return reply(message.ID, map[string]any{"tools": []any{leavePrivateModeSchema}})
		default:
			return fail(message.ID, -32601, "method not found: "+message.Method)
		}
	}
	canAsk := false
	asked := 0
	// ask shows the user the message and reports whether they agreed. Some
	// agents accept an elicitation themselves when no one is there to ask
	// (Codex 0.172 in `codex exec`), with nothing filled in, so agreeing is
	// ticking the box, not only accepting.
	ask := func(text string) (bool, error) {
		asked++
		id := json.RawMessage(fmt.Sprintf(`"leave-private-%d"`, asked))
		if err := encoder.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "method": "elicitation/create", "params": map[string]any{
			"message": text, "requestedSchema": map[string]any{
				"type":       "object",
				"properties": map[string]any{leaveField: map[string]any{"type": "boolean", "title": "Leave private mode", "default": false}},
				"required":   []string{leaveField},
			},
		}}); err != nil {
			return false, err
		}
		for {
			message, err := read()
			if err != nil {
				return false, err
			}
			switch {
			case message.Method == "" && string(message.ID) == string(id):
				var result struct {
					Action  string `json:"action"`
					Content struct {
						Leave bool `json:"leave"`
					} `json:"content"`
				}
				agreed := message.Error == nil && json.Unmarshal(message.Result, &result) == nil &&
					result.Action == "accept" && result.Content.Leave
				return agreed, nil
			case message.Method != "" && message.ID != nil:
				if err := answer(message); err != nil {
					return false, err
				}
			}
		}
	}

	for {
		message, err := read()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if message.Method == "" || message.ID == nil {
			continue
		}
		switch message.Method {
		case "initialize":
			var params struct {
				ProtocolVersion string `json:"protocolVersion"`
				Capabilities    struct {
					Elicitation json.RawMessage `json:"elicitation"`
				} `json:"capabilities"`
			}
			_ = json.Unmarshal(message.Params, &params)
			canAsk = params.Capabilities.Elicitation != nil
			err = reply(message.ID, map[string]any{
				"protocolVersion": params.ProtocolVersion,
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": agents.PrivateToolServer, "version": cliVersion},
				"instructions":    privateSessionInstructions,
			})
		case "tools/call":
			var params struct {
				Name      string `json:"name"`
				Arguments struct {
					Reason string `json:"reason"`
				} `json:"arguments"`
			}
			_ = json.Unmarshal(message.Params, &params)
			if params.Name != leavePrivateModeTool || store.read == nil {
				err = fail(message.ID, -32602, "unknown tool: "+params.Name)
				break
			}
			var text string
			var isError bool
			text, isError, err = leavePrivateMode(params.Arguments.Reason, canAsk, ask, store)
			if err == nil {
				err = reply(message.ID, map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}, "isError": isError})
			}
		default:
			err = answer(message)
		}
		if err != nil {
			return err
		}
	}
}

// leavePrivateMode asks the user to let the session leave private mode and
// returns what the agent is told.
func leavePrivateMode(reason string, canAsk bool, ask func(string) (bool, error), store privateSessionStore) (string, bool, error) {
	session, err := store.read()
	if err != nil {
		return err.Error(), true, nil
	}
	if session.Escalated {
		return "This session already left private mode; it runs on " + modelLabel(session.EscalateTo) + ".", false, nil
	}
	if store.harnessAsks {
		return leftPrivateMode(session, store)
	}
	if !canAsk {
		return "This agent cannot ask the user to confirm, so the session stays private. Carry on with the local model.", true, nil
	}
	question := "Let the agent leave private mode?"
	if reason != "" {
		question += "\n\n" + reason
	}
	question += "\n\nThe rest of this session runs on " + modelLabel(session.EscalateTo) + ", which leaves this computer. It stays out of Activity."
	agreed, err := ask(question)
	if err != nil {
		return "", false, err
	}
	if !agreed {
		return "The user kept this session private. Carry on with the local model, and don't ask again unless the user does.", false, nil
	}
	return leftPrivateMode(session, store)
}

func leftPrivateMode(session gateway.PrivateSession, store privateSessionStore) (string, bool, error) {
	if err := store.escalate(); err != nil {
		return err.Error(), true, nil
	}
	return "The user let this session leave private mode: your next requests run on " + modelLabel(session.EscalateTo) + ". It stays out of Activity.", false, nil
}

// modelLabel names a model the way the agent's model picker does.
func modelLabel(model string) string {
	if model == agents.RoutingModel {
		return "Dari Routing"
	}
	return strings.TrimPrefix(model, agents.ExplicitModelPrefix)
}
