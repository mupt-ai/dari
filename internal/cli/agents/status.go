package agents

import (
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"unicode"
)

// Status is the common display contract. Remaining counts turns after the
// current response; the display includes the current turn. Pinned marks a
// session-pinned decision, which replaces the lease. RequestID is the last
// response's routing request, which opens its conversation in Activity;
// Private marks a request kept out of Activity, which shows instead.
type Status struct {
	Model     string `json:"selected_model"`
	Thinking  string `json:"reasoning_effort"`
	Remaining *int   `json:"lease_turns_remaining"`
	Pinned    bool   `json:"session_pinned"`
	RequestID string `json:"request_id"`
	Private   bool   `json:"private"`
}

// Requests through a gateway (NoActivityLinkEnv, or GatewayURLEnv from
// launches before it), and those a model on this computer served, never reach
// the Activity dashboard, so they get no link.
const dashboardBaseURL = "https://app.dari.dev"

func (s Status) String() string {
	model := StatusLabel(s.Model)
	if model == "" {
		return ""
	}
	parts := []string{model}
	if thinking := StatusLabel(s.Thinking); thinking != "" && thinking != "off" {
		parts = append(parts, thinking)
	}
	if s.Pinned {
		parts = append(parts, "pinned")
	} else if s.Remaining != nil && *s.Remaining >= 0 && *s.Remaining < 1_000_000 {
		turns := *s.Remaining + 1
		unit := "turns"
		if turns == 1 {
			unit = "turn"
		}
		parts = append(parts, fmt.Sprintf("lease %d %s left", turns, unit))
	}
	if s.Private {
		parts = append(parts, "private")
	} else if requestID := StatusLabel(s.RequestID); requestID != "" && !strings.HasPrefix(model, "local/") && os.Getenv(NoActivityLinkEnv) == "" && os.Getenv(GatewayURLEnv) == "" {
		parts = append(parts, dashboardBaseURL+"/activity/conversations/"+url.PathEscape(requestID))
	}
	return strings.Join(parts, " · ")
}

// StatusLabel is a value made safe for one status line: no control or
// format characters.
func StatusLabel(value string) string {
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, value)
	return strings.TrimSpace(value)
}

// StatusFromHeaders reads the routing headers Dari sets on every response.
func StatusFromHeaders(headers http.Header) Status {
	status := Status{
		Model:     headers.Get("x-dari-selected-model"),
		Thinking:  headers.Get("x-dari-thinking-level"),
		Pinned:    headers.Get("x-dari-session-pinned") == "true",
		RequestID: headers.Get("x-request-id"),
		Private:   headers.Get("x-dari-private") == "true",
	}
	if remaining, err := strconv.Atoi(headers.Get("x-dari-lease-turns-remaining")); err == nil {
		status.Remaining = &remaining
	}
	return status
}

// StatusExecutable is the Dari binary, whose hidden agent-status command
// renders the status line for agents that shell out to it.
func StatusExecutable() (string, error) {
	path, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("locate Dari status renderer: %w", err)
	}
	return path, nil
}

// StatusEnvironment tells an in-agent integration how to render status. The
// TypeScript integrations read these rather than having values spliced in.
func StatusEnvironment() (map[string]string, error) {
	executable, err := StatusExecutable()
	if err != nil {
		return nil, err
	}
	return map[string]string{
		"DARI_STATUS_EXECUTABLE": executable,
	}, nil
}

func ShellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}
