package cli

import (
	"context"
	"fmt"
	"io"
	"net/http"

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
// and none otherwise. With lenient, a gateway that cannot be read only warns,
// for a listing; a decision that counts this computer's plans must not
// mistake an unread gateway for none.
func computerSubscriptions(ctx context.Context, stderr io.Writer, lenient bool) ([]subscriptionCredential, *api.Client, error) {
	settings, ok, err := gateway.Load()
	if err != nil || !ok || settings.LocalKey == "" {
		return nil, nil, err
	}
	if !gateway.HasDatabase() && !gateway.Healthy(ctx) {
		return nil, nil, nil
	}
	client, err := computerClient(ctx, nil, stderr)
	var plans []subscriptionCredential
	if err == nil {
		plans, err = listSubscriptions(ctx, client)
	}
	if err != nil && lenient {
		// The page still shows and manages the API keys.
		agentStep(stderr, fmt.Sprintf("Could not read the plans on this computer (%v)", err))
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return plans, client, nil
}

// listSubscriptions is the user's plans on a gateway, in connection order per
// provider. Usage that is read only on request is read again when stale.
func listSubscriptions(ctx context.Context, client *api.Client) ([]subscriptionCredential, error) {
	var listed struct {
		Credentials []subscriptionCredential `json:"credentials"`
	}
	if err := client.Do(ctx, http.MethodGet, "/v1/organizations/current/credentials?refresh_usage=true", nil, &listed); err != nil {
		return nil, api.HumanError(err)
	}
	return personalSubscriptions(listed.Credentials), nil
}

// hasBankedResets reports whether the plan banks limit resets: a Claude Code
// plan, or a ChatGPT plan signed in with Codex's sign-in.
func hasBankedResets(subscription subscriptionCredential) bool {
	provider := subscriptionProviderFor(subscription.OAuthProvider)
	return provider == claudeSubscription || (provider == codexSubscription && subscription.SafeMetadata["sign_in"] == "codex")
}
