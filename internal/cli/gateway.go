package cli

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/auth"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/state"
)

// Every launch routes through a Dari Gateway: the one this CLI runs on this
// computer, connected to hosted Dari while the user is signed in and
// standalone, serving only the plans and keys saved here, while nobody is.
// DARI_GATEWAY_URL points the launchers and subscription commands at another
// gateway instead; they then make no hosted control-plane calls.
const (
	gatewayURLEnv = agents.GatewayURLEnv
	gatewayKeyEnv = "DARI_GATEWAY_KEY"
)

// A gateway run elsewhere reads each model provider's API key from the standard
// variable in its own environment; this computer's gateway serves only the keys
// saved on its Accounts page, never ones exported in the shell.
var errGatewayProviderKeys = fmt.Errorf("a gateway run elsewhere reads provider keys from its own environment, such as " +
	"ANTHROPIC_API_KEY, OPENAI_API_KEY, META_API_KEY, OPENROUTER_API_KEY, or AI_GATEWAY_API_KEY for Vercel AI Gateway; " +
	"for this computer's gateway, save them with `dari accounts` (signed out) or `dari accounts provider` (signed in)")

type gatewayConfig struct {
	url string
	key string
	// local is the gateway this CLI runs on this computer; the other is the
	// one DARI_GATEWAY_URL names.
	local    bool
	settings gateway.Settings
}

// gatewayFromEnv returns nil when DARI_GATEWAY_URL is unset.
func gatewayFromEnv() (*gatewayConfig, error) {
	raw := strings.TrimSpace(os.Getenv(gatewayURLEnv))
	if raw == "" {
		return nil, nil
	}
	base, err := normalizeGatewayURL(raw)
	if err != nil {
		return nil, fmt.Errorf("%s must be an http or https URL", gatewayURLEnv)
	}
	key := strings.TrimSpace(os.Getenv(gatewayKeyEnv))
	if key == "" {
		return nil, fmt.Errorf("%s is required when %s is set", gatewayKeyEnv, gatewayURLEnv)
	}
	return &gatewayConfig{url: base, key: key}, nil
}

func normalizeGatewayURL(raw string) (string, error) {
	base := strings.TrimRight(strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(raw), "/"), "/v1"), "/")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", fmt.Errorf("%q is not an http or https URL", raw)
	}
	return base, nil
}

// signedIn reports whether this machine routes through hosted Dari: a browser
// sign-in, or a Dari key in the environment. The routing key a parent launch
// exported for its agent is its gateway's, so it is not one.
func signedIn() bool {
	if auth.EnvAPIKeyValue() != "" || userRoutingKey() != "" {
		return true
	}
	s, err := state.Load()
	return err == nil && (s.SupabaseSession != nil || s.CurrentOrg() != nil)
}

// standaloneGateway is the gateway a launch routes through when it is not
// connected to hosted Dari: the one DARI_GATEWAY_URL names, else this
// computer's own while nobody is signed in. nil means the user is signed in,
// and this computer's gateway runs connected to their account.
func standaloneGateway() (*gatewayConfig, error) {
	if gw, err := gatewayFromEnv(); gw != nil || err != nil {
		return gw, err
	}
	if signedIn() {
		return nil, nil
	}
	return computerGatewayConfig()
}

// computerGatewayConfig is this computer's gateway as its saved settings
// describe it, with its key made the first time. It is not started.
func computerGatewayConfig() (*gatewayConfig, error) {
	settings, _, err := gateway.Load()
	if err != nil {
		return nil, err
	}
	if settings.LocalKey == "" {
		if settings, err = mintGatewayKey(); err != nil {
			return nil, err
		}
	}
	return &gatewayConfig{url: gateway.LocalURL(), key: settings.LocalKey, local: true, settings: settings}, nil
}

// mintGatewayKey saves a key for this computer's gateway unless another
// process saved one first. It holds a lock across reading and writing, so two
// first launches agree on one key and neither drops what the other saved.
func mintGatewayKey() (gateway.Settings, error) {
	dir, err := gateway.Dir()
	if err != nil {
		return gateway.Settings{}, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return gateway.Settings{}, err
	}
	lock, err := lockFile(filepath.Join(dir, "settings.lock"), true)
	if err != nil {
		return gateway.Settings{}, err
	}
	defer lock.Close()
	settings, _, err := gateway.Load()
	if err != nil || settings.LocalKey != "" {
		return settings, err
	}
	if settings.LocalKey, err = gateway.NewKey(); err != nil {
		return settings, err
	}
	return settings, gateway.Save(settings)
}

// ensure starts this computer's gateway if it is not running; other gateways
// run elsewhere.
func (gw *gatewayConfig) ensure(ctx context.Context, stderr io.Writer) error {
	if !gw.local {
		return nil
	}
	return gateway.EnsureRunning(ctx, gw.settings, cliVersion, func(line string) { agentStep(stderr, line) })
}

// subscriptionClient authenticates subscription commands with the standalone
// gateway's key, and otherwise with the current organization's key.
func subscriptionClient(ctx context.Context, gf *globalFlags, stderr io.Writer) (*api.Client, error) {
	gw, err := standaloneGateway()
	if err != nil {
		return nil, err
	}
	if gw != nil {
		if err := gw.ensure(ctx, stderr); err != nil {
			return nil, err
		}
		return api.New(gw.url).WithBearer(gw.key), nil
	}
	apiURL, err := gf.resolveAPIURL()
	if err != nil {
		return nil, err
	}
	return auth.OrgKeyClient(apiURL)
}

// subscriptionRequest is orgKeyRequest for the subscription commands, which
// talk to the standalone gateway when there is one.
func subscriptionRequest(cmd *cobra.Command, gf *globalFlags, method, path string, body, out any) error {
	client, err := subscriptionClient(cmd.Context(), gf, cmd.ErrOrStderr())
	if err != nil {
		return err
	}
	return client.Do(cmd.Context(), method, path, body, out)
}
