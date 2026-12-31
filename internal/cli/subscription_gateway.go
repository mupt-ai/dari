package cli

import (
	"context"
	"io"
	"net/http"
	"slices"
	"time"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

// Subscription plans live only on a gateway: this computer's, or the one
// DARI_GATEWAY_URL names. Hosted Dari holds none.

// selfHostedGateway reports whether DARI_GATEWAY_URL points launches and
// subscriptions at a gateway run elsewhere.
func selfHostedGateway() (bool, error) {
	gw, err := gatewayFromEnv()
	return gw != nil, err
}

// computerGateway starts this computer's gateway and returns it: connected to
// hosted Dari while the user is signed in, standalone otherwise.
func computerGateway(ctx context.Context, stdin io.Reader, stderr io.Writer) (*gatewayConfig, error) {
	hostedKey := ""
	if signedIn() {
		access, err := resolveAgentRoutingAccess(ctx, stdin, stderr)
		if err != nil {
			return nil, err
		}
		hostedKey = access.key
	}
	return launchGateway(ctx, hostedKey, stderr)
}

// launchGateway starts this computer's gateway, connected to hosted Dari with
// the user's routing key ("" starts it standalone). Every launch runs through
// it, so one that will not start fails the launch. Tests replace it so none
// starts.
var launchGateway = func(ctx context.Context, hostedKey string, stderr io.Writer) (*gatewayConfig, error) {
	gw, err := computerGatewayConfig()
	if err != nil {
		return nil, err
	}
	if hostedKey != "" {
		gw.settings.Hosted = &gateway.Hosted{URL: routingBaseURL, Key: hostedKey}
	}
	return gw, gw.ensure(ctx, stderr)
}

func gatewayClient(gw *gatewayConfig) *api.Client {
	return api.New(gw.url).WithBearer(gw.key)
}

// computerClient is the API of this computer's gateway, started as
// computerGateway starts it. Tests replace it so none starts.
var computerClient = func(ctx context.Context, stdin io.Reader, stderr io.Writer) (*api.Client, error) {
	gw, err := computerGateway(ctx, stdin, stderr)
	if err != nil {
		return nil, err
	}
	return gatewayClient(gw), nil
}

// planClient is the API of the gateway that holds the user's plans: the one
// DARI_GATEWAY_URL names, else this computer's, started if it is not running.
func planClient(ctx context.Context, stdin io.Reader, stderr io.Writer) (*api.Client, error) {
	gw, err := gatewayFromEnv()
	if err != nil {
		return nil, err
	}
	if gw != nil {
		return gatewayClient(gw), nil
	}
	return computerClient(ctx, stdin, stderr)
}

// connectOnComputer signs a plan in on this computer's gateway.
func connectOnComputer(ctx context.Context, provider agentSubscriptionProvider, stdin io.Reader, stderr io.Writer) error {
	client, err := computerClient(ctx, stdin, stderr)
	if err != nil {
		return err
	}
	return connectAgentPersonalSubscription(ctx, provider, client, stdin, stderr, "")
}

// computerSubscriptions are the plans on this computer's gateway and the API
// that manages them: read when the gateway has stored anything or is running,
// and none otherwise. A gateway that cannot be read is an error, never no
// plans: a launch and the Accounts page both count what is here.
func computerSubscriptions(ctx context.Context, stderr io.Writer) ([]subscriptionCredential, *api.Client, error) {
	settings, ok, err := gateway.Load()
	if err != nil || !ok || settings.LocalKey == "" {
		return nil, nil, err
	}
	if !gateway.HasDatabase() && !gateway.Healthy(ctx) {
		return nil, nil, nil
	}
	client, err := computerClient(ctx, nil, stderr)
	if err != nil {
		return nil, nil, err
	}
	plans, err := listSubscriptions(ctx, client, false)
	if err != nil {
		return nil, nil, err
	}
	return plans, client, nil
}

// listSubscriptions is the user's plans on a gateway, in connection order per
// provider. With refreshUsage, the gateway rechecks usage before replying.
func listSubscriptions(ctx context.Context, client *api.Client, refreshUsage bool) ([]subscriptionCredential, error) {
	path := "/v1/organizations/current/credentials"
	if refreshUsage {
		path += "?refresh_usage=true"
	}
	return subscriptionsAt(ctx, client, path)
}

func subscriptionsAt(ctx context.Context, client *api.Client, path string) ([]subscriptionCredential, error) {
	var listed struct {
		Credentials []subscriptionCredential `json:"credentials"`
	}
	if err := client.Do(ctx, http.MethodGet, path, nil, &listed); err != nil {
		return nil, api.HumanError(err)
	}
	return personalSubscriptions(listed.Credentials), nil
}

// Age controls the loading indicator, not whether Accounts rechecks usage.
const usageRefreshInterval = time.Minute

func needsUsageRefresh(subscription subscriptionCredential) bool {
	switch subscription.OAuthProvider {
	case codexSubscription.id:
		return subscription.codexSignIn()
	case claudeSubscription.id, opencodeGoSubscription.id, vercelTokenPassSubscription.id:
		return true
	default:
		return false
	}
}

func (subscription subscriptionCredential) usageObservedAt() time.Time {
	if subscription.Usage == nil || subscription.Usage.ObservedAt == nil {
		return time.Time{}
	}
	at, _ := time.Parse(time.RFC3339Nano, *subscription.Usage.ObservedAt)
	return at
}

type subscriptionUsageFetch struct {
	done      chan struct{}
	cancel    context.CancelFunc
	startedAt time.Time
	plans     []subscriptionCredential
}

func fetchSubscriptionUsage(ctx context.Context, client *api.Client) *subscriptionUsageFetch {
	ctx, cancel := context.WithCancel(ctx)
	fetch := &subscriptionUsageFetch{done: make(chan struct{}), cancel: cancel, startedAt: time.Now()}
	go func() {
		defer close(fetch.done)
		defer cancel()
		fetch.plans, _ = listSubscriptions(ctx, client, true)
	}()
	return fetch
}

func (fetch *subscriptionUsageFetch) stop() {
	if fetch != nil {
		fetch.cancel()
	}
}

func (fetch *subscriptionUsageFetch) showsLoading(plan subscriptionCredential) bool {
	return fetch != nil && plan.codexSignIn() && fetch.startedAt.Sub(plan.usageObservedAt()) >= usageRefreshInterval
}

func (fetch *subscriptionUsageFetch) choiceRefresh(plans []subscriptionCredential, animate bool, render func([]string, []agentChoiceOption, []subscriptionCredential, string) ([]string, []agentChoiceOption)) agentChoiceRefresh {
	if fetch == nil {
		return agentChoiceRefresh{}
	}
	return agentChoiceRefresh{ready: fetch.done, animate: animate, render: func(summary []string, options []agentChoiceOption, frame string) ([]string, []agentChoiceOption) {
		if frame == "" {
			return render(summary, options, withRefreshedUsage(plans, fetch.plans), "")
		}
		return render(summary, options, plans, frame)
	}}
}

// Only overlay newer usage from the same credential, and whether its sign-in
// still works, which reading the usage finds out; never the listing, its
// order, or its settings. An error or missing report leaves the cache intact.
func withRefreshedUsage(plans, refreshed []subscriptionCredential) []subscriptionCredential {
	byID := make(map[string]subscriptionCredential, len(refreshed))
	for _, plan := range refreshed {
		if plan.ID != "" {
			byID[plan.ID] = plan
		}
	}
	updated := slices.Clone(plans)
	for i, plan := range updated {
		fresh := byID[plan.ID]
		if fresh.ID == "" ||
			fresh.SafeMetadata["sign_in"] != plan.SafeMetadata["sign_in"] ||
			fresh.SafeMetadata["account_id"] != plan.SafeMetadata["account_id"] ||
			fresh.SafeMetadata["account_email"] != plan.SafeMetadata["account_email"] {
			continue
		}
		updated[i].NeedsReconnect, updated[i].SignInExpiresAt = fresh.NeedsReconnect, fresh.SignInExpiresAt
		if fresh.usageObservedAt().After(plan.usageObservedAt()) {
			updated[i].Usage = fresh.Usage
		}
	}
	return updated
}

// hasBankedResets reports whether the plan banks limit resets: a Claude Code
// plan, or a ChatGPT plan signed in with Codex's sign-in.
func hasBankedResets(subscription subscriptionCredential) bool {
	return subscription.OAuthProvider == claudeSubscription.id || subscription.codexSignIn()
}

func (subscription subscriptionCredential) codexSignIn() bool {
	return subscription.OAuthProvider == codexSubscription.id && subscription.SafeMetadata["sign_in"] == "codex"
}
