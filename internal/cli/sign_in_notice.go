package cli

import (
	"context"
	"errors"
	"io"
	"os"
	"slices"
	"time"

	"github.com/mupt-ai/dari/internal/api"
)

// signInEndsSoon is how long before a sign-in ends the CLI asks for a new
// one. Claude ends a sign-in up to three days before the date it gives.
const signInEndsSoon = 3 * 24 * time.Hour

// reconnectWait is how long a launch shows accounts to reconnect before it
// goes on without them, so one started by a script or another agent never
// waits for a key.
const reconnectWait = 10 * time.Second

// signInNotice says a subscription's sign-in expired, or will soon, and
// whether it already has. It is empty while the sign-in is good.
func signInNotice(subscription subscriptionCredential, now time.Time) (notice string, expired bool) {
	if subscription.NeedsReconnect {
		return "Sign-in expired", true
	}
	if subscription.SignInExpiresAt == nil {
		return "", false
	}
	ends, err := time.Parse(time.RFC3339Nano, *subscription.SignInExpiresAt)
	if err != nil || ends.Sub(now) > signInEndsSoon {
		return "", false
	}
	if !ends.After(now) {
		return "Sign-in expired", true
	}
	return "Sign-in ends by " + ends.Local().Format("Jan 2"), false
}

// pausedReason is why a plan serves nothing now when no usage limit says so:
// the provider refused it. A plan at a limit shows that window full instead.
func pausedReason(subscription subscriptionCredential) string {
	if subscriptionStatus(subscription) != "held" || subscription.UnavailableReason == nil {
		return ""
	}
	if subscription.Usage != nil && slices.ContainsFunc(subscription.Usage.Windows, func(window subscriptionUsageWindow) bool {
		return window.ModelFamily == "" && window.Utilization >= 1
	}) {
		return ""
	}
	return *subscription.UnavailableReason
}

// signInAccount names a subscription by its provider and account.
func signInAccount(plan subscriptionCredential) string {
	return subscriptionProviderFor(plan.OAuthProvider).name + " · " + subscriptionName(plan)
}

// offerReconnect shows the user's accounts whose sign-in expired, or will
// soon, before an agent starts without them, and signs in to the ones they
// choose. Agents draw over the terminal, so it is a page and not a line;
// where nobody can answer a page it prints one line for each account.
func offerReconnect(ctx context.Context, client *api.Client, stdin io.Reader, stderr io.Writer) error {
	page := loginInputPolling && agentInputIsTerminal(stdin) && agentInputIsTerminal(stderr) && agentInputIsTerminal(os.Stdout)
	return offerReconnectOn(ctx, client, stdin, stderr, page, reconnectWait)
}

func offerReconnectOn(ctx context.Context, client *api.Client, stdin io.Reader, stderr io.Writer, page bool, wait time.Duration) error {
	problem := ""
	for {
		listCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		plans, err := listSubscriptions(listCtx, client, false)
		cancel()
		if err != nil {
			// This is only a notice: the launch says itself when the gateway
			// does not answer.
			return nil
		}
		plans = slices.DeleteFunc(plans, func(plan subscriptionCredential) bool {
			notice, _ := signInNotice(plan, time.Now())
			return notice == ""
		})
		if len(plans) == 0 {
			return nil
		}

		title := "Sign-In Ending Soon"
		options := []agentChoiceOption{}
		width := 0
		for _, plan := range plans {
			width = max(width, len([]rune(signInAccount(plan))))
		}
		for _, plan := range plans {
			notice, expired := signInNotice(plan, time.Now())
			color := ansiCoral
			if expired {
				title, color = "Sign-In Expired", ansiRed
			}
			if !page {
				agentPrintln(stderr, signInAccount(plan)+": "+notice+". Run `dari accounts` to reconnect it.")
			}
			options = append(options, agentChoiceOption{label: "Reconnect " + padRight(signInAccount(plan), width) + "  " + color + notice + ansiReset})
		}
		if !page {
			return nil
		}
		details := []string{}
		if problem != "" {
			details = append(details, "  "+ansiRed+problem+ansiReset)
		}
		options = append(options, agentChoiceOption{label: "Continue Without Reconnecting", gap: true})

		choice, err := runAgentChoicePageTimed(stdin, stderr, title, nil, details, options, "esc continue", agentChoiceRefresh{}, agentAutoPick{after: wait, choice: len(plans)})
		if errors.Is(err, errAgentChoiceCanceled) || (err == nil && choice == len(plans)) {
			return nil
		}
		if err != nil {
			return err
		}
		// Someone is here now, so nothing is chosen for them again.
		wait, problem = 0, ""
		plan := plans[choice]
		err = connectAgentPersonalSubscription(ctx, subscriptionProviderFor(plan.OAuthProvider), client, stdin, stderr, plan.Name)
		if err != nil && !errors.Is(err, errAgentChoiceCanceled) {
			problem = err.Error()
		}
	}
}
