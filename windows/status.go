package main

import (
	"context"
	"encoding/json"
	"strings"
)

// linkStatus is the part of `dari link status --json` the tray reads.
type linkStatus struct {
	Paired    bool   `json:"paired"`
	SignedIn  bool   `json:"signed_in"`
	Paused    bool   `json:"paused"`
	Gateway   string `json:"gateway"`
	Relay     string `json:"relay"`
	UserEmail string `json:"user_email"`
	Plans     []struct {
		Provider     string `json:"provider"`
		Label        string `json:"label"`
		AccountEmail string `json:"account_email"`
	} `json:"plans"`
}

type linkState int

const (
	stateOff linkState = iota
	stateConnecting
	statePaused
	stateOnline
)

func (s linkStatus) state() linkState {
	switch {
	case s.Paused:
		return statePaused
	case s.Gateway != "running":
		return stateOff
	case s.Relay == "connected":
		return stateOnline
	case s.Relay == "connecting":
		return stateConnecting
	}
	return stateOff
}

// setUp is whether this computer can serve Dari Link at all: paired, or signed
// in with the dari CLI.
func (s linkStatus) setUp() bool { return s.Paired || s.SignedIn }

// needsSignIn is whether "Sign In" is what this computer needs before apps can
// reach it. Dari turned it away when the relay refused it.
func (s linkStatus) needsSignIn() bool { return !s.setUp() || s.Relay == "refused" }

func (state linkState) title() string {
	switch state {
	case stateOnline:
		return "Online"
	case stateConnecting:
		return "Connecting…"
	case statePaused:
		return "Paused"
	}
	return "Offline"
}

// kinds are the plans this computer can sign in to, as `dari accounts` calls them.
var kinds = map[string]string{
	"anthropic_claude_code": "Claude",
	"openai_codex":          "ChatGPT",
	"xai_grok":              "Grok",
	"meta_muse":             "Muse",
	"opencode_go":           "OpenCode Go",
	"vercel_token_pass":     "Token Pass",
}

// planTitle is a plan's kind, then which account it is: "ChatGPT · ada@example.com".
func planTitle(provider, label, email string) string {
	name := kinds[provider]
	if name == "" {
		words := strings.Split(provider, "_")
		for i, word := range words {
			if word != "" {
				words[i] = strings.ToUpper(word[:1]) + word[1:]
			}
		}
		name = strings.Join(words, " ")
	}
	for _, which := range []string{label, email} {
		if which != "" {
			return name + " · " + which
		}
	}
	return name
}

// read is the current status.
func readStatus(ctx context.Context, run runner) (linkStatus, error) {
	var status linkStatus
	out, err := run(ctx, "link", "status", "--json")
	if err != nil {
		return status, err
	}
	return status, json.Unmarshal(out, &status)
}
