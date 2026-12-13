package cli

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/api"
)

// routerProvider is the router provider whose models the subscription serves,
// and vendor the company whose sign-in connects it. A device-code sign-in shows
// a code to enter at the vendor; a sign-in whose authorization URL returns to
// 127.0.0.1 lands on a listener the CLI runs; the others paste back the
// vendor's code.
// buyURL is the vendor's plan page, where another account can subscribe, and
// billingURL where the signed-in account changes or cancels its plan. A
// pastedKey plan connects with a key the user creates at the vendor instead of
// a sign-in.
type agentSubscriptionProvider struct {
	id, name, routerProvider, vendor string
	deviceCode                       bool
	buyURL, billingURL               string
	pastedKey                        bool
}

// subscriptionTerms is what each provider's terms say about using its plan
// through Dari, shown before the sign-in.
var subscriptionTerms = map[string]string{
	"anthropic_claude_code": "Anthropic allows Claude plans only in Claude Code and its own apps, and may suspend accounts used otherwise. Dari serves this plan only to Claude Code, but it holds the sign-in and pools accounts itself.",
	"xai_grok":              "xAI's terms bar making your account available to other software. Using a Grok plan through Dari may put the account at risk.",
	"meta_muse":             "Meta limits this plan to Muse Code and bars gateways. Using it through Dari may put the account at risk.",
	"opencode_go":           "OpenCode Go is meant for coding agents, for your own use only.",
}

var (
	claudeSubscription = agentSubscriptionProvider{"anthropic_claude_code", "Claude Code", "anthropic", "Anthropic", false, "https://claude.ai/upgrade", "https://claude.ai/settings/billing", false}
	// ChatGPT signs in with Sign in with ChatGPT, to a loopback the CLI listens
	// on, or with the Codex CLI's device code (chatgptSignIns).
	codexSubscription = agentSubscriptionProvider{"openai_codex", "ChatGPT", "openai", "OpenAI", false, "https://chatgpt.com/#pricing", "https://chatgpt.com/#settings/Account", false}
	// Muse Code subscriptions serve only Muse Code.
	museSubscription = agentSubscriptionProvider{"meta_muse", "Muse Code", "meta", "Meta", true, "https://accountscenter.meta.com/muse_code/", "https://accountscenter.meta.com/muse_code/", false}
	// OpenCode Go signs in with the OpenCode Console device flow that
	// `opencode auth login` runs.
	opencodeGoSubscription = agentSubscriptionProvider{"opencode_go", "OpenCode Go", "opencode-go", "OpenCode", true, "https://opencode.ai/go", "https://opencode.ai/console", false}
	// Grok signs in with xAI's device flow and serves any client.
	grokSubscription = agentSubscriptionProvider{"xai_grok", "Grok", "xai", "xAI", true, "https://grok.com/plans", "https://grok.com/plans", false}
	// Vercel Token Pass connects with a Token Pass key, created with
	// `vercel token-pass`, and serves only Vercel's featured models.
	vercelTokenPassSubscription = agentSubscriptionProvider{"vercel_token_pass", "Vercel Token Pass", "vercel-token-pass", "Vercel", false, "https://vercel.com/get/token-pass", "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Ftoken-pass", true}
)

// chatgptSignIn is one way to sign in a ChatGPT plan on this computer. The
// gateway serves it from OpenAI's public API or the Codex backend, and only
// the Codex backend reports usage and banks limit resets.
type chatgptSignIn struct {
	id, label, description, terms string
}

var chatgptSignIns = []chatgptSignIn{
	{"codex", "Codex", "The Codex CLI's sign-in. It shows usage limits and banked resets.",
		"This signs in as the Codex CLI, which OpenAI offers for Codex. Using it through Dari may put the account at risk."},
	{"chatgpt", "Sign In With ChatGPT", "OpenAI's sign-in for apps on your computer. It shows no usage limits or banked resets.",
		"This uses OpenAI's Sign in with ChatGPT. Requests count toward your ChatGPT plan's limits, which your other apps share."},
}

type chatgptSignInKey struct{}

// withChatGPTSignIn carries `--sign-in` to the connect that needs it.
func withChatGPTSignIn(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, chatgptSignInKey{}, id)
}

// chooseChatGPTSignIn is `--sign-in` when given, else the picker in a
// terminal, else Codex, the first.
func chooseChatGPTSignIn(ctx context.Context, stdin io.Reader, stderr io.Writer) (chatgptSignIn, error) {
	if id, _ := ctx.Value(chatgptSignInKey{}).(string); id != "" {
		i := slices.IndexFunc(chatgptSignIns, func(s chatgptSignIn) bool { return s.id == id })
		if i < 0 {
			return chatgptSignIn{}, fmt.Errorf("--sign-in must be chatgpt or codex, got %q", id)
		}
		return chatgptSignIns[i], nil
	}
	if !agentInputIsTerminal(stdin) {
		return chatgptSignIns[0], nil
	}
	options := make([]agentChoiceOption, len(chatgptSignIns))
	for i, signIn := range chatgptSignIns {
		options[i] = agentChoiceOption{label: signIn.label, description: signIn.description}
	}
	options[0].label += " (Default)"
	choice, err := runAgentChoiceTUI(stdin, stderr, "How Should ChatGPT Sign In?", nil, options)
	if err != nil {
		return chatgptSignIn{}, err
	}
	return chatgptSignIns[choice], nil
}

// OpenCode, Pi, OpenClaw, and Hermes Agent use the organization's default
// router, but their subscription decision is per user and launcher, not
// implied by a cached router or login. It returns the router as saved and
// how many API keys the Accounts page connected.
func ensureDefaultAgentSubscription(ctx context.Context, agent string, client *api.Client, router agentRouter, stdin io.Reader, stderr io.Writer) (agentRouter, int, error) {
	optedOut, err := agentSubscriptionOptedOut(ctx, client, agent)
	if err != nil {
		return router, 0, err
	}
	resolution, resolveErr := resolveAgentPersonalSubscription(ctx, agentSubscriptionProviders(agent), client, stdin, stderr, optedOut)
	if resolution.preferenceChanged {
		if err := saveAgentSubscriptionOptOut(ctx, client, agent, !resolution.enabled); err != nil {
			return router, 0, err
		}
	}
	// Enable the shared router only when this launch newly connected a
	// subscription. Do not disable it when another user opts out, and do not
	// re-enable it just because a credential already exists. Accounts connected
	// before an error are stored, so route through them before reporting it.
	if resolution.connectedNow {
		if router, err = setAgentRouterSubscription(ctx, client, router, agentSubscriptionProviders(agent), true); err != nil {
			return router, 0, err
		}
	}
	return router, resolution.keysAdded, resolveErr
}

// agentSubscriptionProviders are the subscriptions an agent can use, its own
// first.
func agentSubscriptionProviders(agent string) []agentSubscriptionProvider {
	return agentSetups[agent].subscriptions
}

// subscriptionLines is one subscription: its provider, name, and plan, then
// a line for each quota window, each model at its own limit, and its renewal.
func subscriptionLines(subscription subscriptionCredential, showProvider bool) []string {
	columns := subscriptionColumnsFor([]subscriptionCredential{subscription})
	lines := []string{"  " + ansiGray + "•" + ansiReset + " " + subscriptionLabel(subscription, showProvider, columns)}
	for _, detail := range subscriptionDetailLines(subscription, columns) {
		lines = append(lines, "  "+detail)
	}
	return lines
}

// subscriptionColumns lays out a list of subscriptions: the provider and plan
// columns, and where each name and each meter's use start, the same place.
type subscriptionColumns struct {
	provider, plan, name int
}

func subscriptionColumnsFor(subscriptions []subscriptionCredential) subscriptionColumns {
	columns := subscriptionColumns{}
	meterLabel := 0
	for _, subscription := range subscriptions {
		columns.provider = max(columns.provider, len([]rune(subscriptionProviderFor(subscription.OAuthProvider).name)))
		columns.plan = max(columns.plan, len([]rune(subscriptionPlan(subscription))))
		for _, m := range subscriptionMeters(subscription) {
			meterLabel = max(meterLabel, len([]rune(m.label)))
		}
	}
	kind := columns.provider
	if columns.plan > 0 {
		kind += 1 + columns.plan
	}
	columns.name = max(kind+2, meterLabel+2+usageMeterWidth+2)
	return columns
}

// subscriptionPlan is the plan and workspace in parentheses, "(Team · Mupt)",
// "(Pro)", or empty. One email can hold several workspaces, so the workspace
// tells them apart.
func subscriptionPlan(subscription subscriptionCredential) string {
	parts := []string{}
	if plan := subscription.SafeMetadata["plan"]; plan != "" {
		parts = append(parts, plan)
	}
	if workspace := subscription.SafeMetadata["workspace_name"]; workspace != "" {
		if runes := []rune(workspace); len(runes) > maxWorkspaceName {
			workspace = string(runes[:maxWorkspaceName-1]) + "…"
		}
		parts = append(parts, workspace)
	}
	if len(parts) == 0 {
		return ""
	}
	return "(" + strings.Join(parts, " · ") + ")"
}

// maxWorkspaceName keeps a long workspace name from widening every row.
const maxWorkspaceName = 24

// subscriptionLabel is a subscription's provider, plan, and name, each in its
// column.
func subscriptionLabel(subscription subscriptionCredential, showProvider bool, columns subscriptionColumns) string {
	if !showProvider {
		label := subscriptionName(subscription)
		if plan := subscriptionPlan(subscription); plan != "" {
			label += " " + ansiGray + plan + ansiReset
		}
		return label
	}
	kind := padRight(subscriptionProviderFor(subscription.OAuthProvider).name, columns.provider)
	if columns.plan > 0 {
		kind += " " + padRight(subscriptionPlan(subscription), columns.plan)
	}
	return padRight(kind, columns.name) + subscriptionName(subscription)
}

func padRight(text string, width int) string {
	return text + strings.Repeat(" ", max(0, width-len([]rune(text))))
}

type usageMeter struct {
	label  string
	used   float64
	resets time.Time
}

// subscriptionMeters are a subscription's running quota windows and models
// at their own limit.
func subscriptionMeters(subscription subscriptionCredential) []usageMeter {
	meters := []usageMeter{}
	now := time.Now()
	if subscription.Usage != nil {
		for _, window := range subscription.Usage.Windows {
			resets, err := time.Parse(time.RFC3339Nano, window.ResetsAt)
			if err == nil && resets.After(now) {
				meters = append(meters, usageMeter{window.Label, window.Utilization, resets})
			}
		}
	}
	for _, hold := range activeModelHolds(subscription, now) {
		// A full Fable window already says its models are at their limit.
		if fableWindowFull(subscription) && strings.HasPrefix(hold.Model, "anthropic/claude-fable-") {
			continue
		}
		resets, _ := time.Parse(time.RFC3339Nano, hold.UnavailableUntil)
		meters = append(meters, usageMeter{cmp.Or(hold.DisplayName, hold.Model), 1, resets})
	}
	return meters
}

// subscriptionDetailLines are a subscription's meters, their use starting
// in the name column, then their age and the plan's renewal.
func subscriptionDetailLines(subscription subscriptionCredential, columns subscriptionColumns) []string {
	labelWidth := columns.name - 2 - usageMeterWidth - 2
	lines := []string{}
	for _, m := range subscriptionMeters(subscription) {
		filled := min(usageMeterWidth, int(m.used*usageMeterWidth+0.5))
		bar := ansiReset + strings.Repeat("▰", filled) + ansiGray + strings.Repeat("▱", usageMeterWidth-filled)
		used := padRight(fmt.Sprintf("%.0f%% used", m.used*100), len(usageLimitReached))
		if m.used >= 1 {
			bar = ansiRed + strings.Repeat("▰", usageMeterWidth) + ansiGray
			used = ansiRed + usageLimitReached + ansiGray
		}
		lines = append(lines, "  "+ansiGray+padRight(m.label, labelWidth)+"  "+bar+"  "+used+"  resets "+usageResetTime(m.resets)+ansiReset)
	}
	if age := subscriptionUsageAge(subscription); age != "" && len(lines) > 0 {
		lines = append(lines, "  "+ansiGray+age+ansiReset)
	}
	if renews, err := time.Parse(time.RFC3339, subscription.SafeMetadata["renews_at"]); err == nil && renews.After(time.Now()) {
		// The plan's billing renewal, apart from its usage windows' resets.
		lines = append(lines, "  "+ansiGray+"Plan renews "+renews.Local().Format("Jan 2")+ansiReset)
	}
	return lines
}

// A stale Codex reading is hidden while it is being refreshed, not presented
// as current usage. Model holds and renewal information remain visible.
func subscriptionRefreshingLines(subscription subscriptionCredential, columns subscriptionColumns, frame string) []string {
	subscription.Usage = nil
	lines := []string{"  " + ansiCoral + frame + ansiReset + " " + ansiGray + "Refreshing usage…" + ansiReset}
	return append(lines, subscriptionDetailLines(subscription, columns)...)
}

const usageMeterWidth = 10

// subscriptionProviderFor names the provider of a stored subscription.
func subscriptionProviderFor(oauthProvider string) agentSubscriptionProvider {
	for _, provider := range subscriptionProviders {
		if provider.id == oauthProvider {
			return provider
		}
	}
	return agentSubscriptionProvider{id: oauthProvider, name: oauthProvider}
}
