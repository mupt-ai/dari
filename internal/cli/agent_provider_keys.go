package cli

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"

	"github.com/mupt-ai/dari/internal/api"
)

// agentKeyGateways are the gateways one key can serve most models through,
// in the order the onboarding menu offers them.
var agentKeyGateways = []struct{ provider, name string }{
	{"vercel-ai-gateway", "Vercel AI Gateway"},
	{"openrouter", "OpenRouter"},
}

type agentProviderCredential struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Label           string `json:"label"`
	Provider        string `json:"provider"`
	AuthScheme      string `json:"auth_scheme"`
	CredentialScope string `json:"credential_scope"`
}

// agentKeyCredentialsPageOnly need more than one key, so they are connected
// on the Subscriptions & Keys page of the web app instead of the Accounts page.
var agentKeyCredentialsPageOnly = []string{"azure", "amazon-bedrock"}

// agentAPIKeys are the organization's saved API keys, the first per provider.
func agentAPIKeys(credentials []agentProviderCredential) map[string]agentProviderCredential {
	keys := map[string]agentProviderCredential{}
	for _, credential := range credentials {
		if credential.CredentialScope != "organization" || credential.AuthScheme != "api_key" || credential.Provider == "" {
			continue
		}
		if _, ok := keys[credential.Provider]; !ok {
			keys[credential.Provider] = credential
		}
	}
	return keys
}

// connectAgentAPIKey asks which provider's API key to connect, then saves the
// pasted key. Providers already connected are not offered again. It reports
// whether a key was saved; Back saves none.
func connectAgentAPIKey(ctx context.Context, client *api.Client, stdin io.Reader, stderr io.Writer, connected map[string]agentProviderCredential) (bool, error) {
	catalog, err := fetchAgentModelCatalog(ctx, client)
	if err != nil {
		return false, err
	}
	type keyProvider struct{ provider, name string }
	offered := []keyProvider{}
	options := []agentChoiceOption{}
	// Gateways, where one key serves most models, then the providers' own keys.
	offer := func(provider, name, heading string) {
		if _, ok := connected[provider]; ok || slices.ContainsFunc(offered, func(p keyProvider) bool { return p.provider == provider }) {
			return
		}
		option := agentChoiceOption{label: name}
		if !slices.ContainsFunc(options, func(o agentChoiceOption) bool { return o.heading == heading }) {
			option.heading = heading
		}
		offered = append(offered, keyProvider{provider, name})
		options = append(options, option)
	}
	for _, gateway := range agentKeyGateways {
		offer(gateway.provider, gateway.name, "Gateways")
	}
	for _, group := range catalog.Groups {
		if group.Provider != "" && !slices.Contains(agentKeyCredentialsPageOnly, group.Provider) {
			offer(group.Provider, cmp.Or(group.ProviderLabel, group.Provider), "Providers")
		}
	}
	// Credentials that need more than one key are added in the web app.
	webApp := agentWebAppURL(ctx, client, "/credentials")
	options = append(options,
		agentChoiceOption{label: "AWS Bedrock, Microsoft Azure, or Other " + ansiGray + "(opens the Dari web app)" + ansiReset, heading: "More"},
		agentChoiceOption{label: "Back", gap: true},
	)
	// Esc on the key's input comes back to this list.
	for {
		choice, err := runAgentChoiceTUI(stdin, stderr, "", nil, options)
		if err != nil || choice == len(offered)+1 {
			return false, err
		}
		if choice == len(offered) {
			if webApp == "" || !openAgentBrowser(webApp) {
				where := "on the Subscriptions & Keys page of the Dari web app"
				if webApp != "" {
					where = "at " + webApp
				}
				agentPrintln(stderr, "Add other credentials "+where)
			}
			continue
		}
		saved, err := saveAgentAPIKey(ctx, client, stdin, stderr, offered[choice].provider, offered[choice].name)
		if saved || err != nil {
			return saved, err
		}
	}
}

// agentModelSource is where a model's requests are paid for: the user's
// personal subscription, a saved API key (the model's own provider or a
// gateway that serves it), or Dari credits.
type agentModelSource struct {
	// "subscription", "key", or "managed"; in a template's picker also
	// "connect" (a subscription not yet connected) or "add-key", which enter
	// runs rather than picks.
	kind         string
	provider     string // the provider that serves the model
	credentialID string // the saved key, for "key"
	label        string
}

// action reports whether choosing the source runs a setup step first.
func (source agentModelSource) action() bool {
	return source.kind == "connect" || source.kind == "add-key"
}

// subscriptionOnlyProviders serve models only through a personal
// subscription: no API key or Dari credits pay for them.
var subscriptionOnlyProviders = map[string]bool{
	"opencode-go":       true,
	"vercel-token-pass": true,
}

// saveAgentAPIKey asks for a provider's API key on its own page and saves it
// as an organization credential. It reports whether one was saved; esc
// saves none.
func saveAgentAPIKey(ctx context.Context, client *api.Client, stdin io.Reader, stderr io.Writer, provider, name string) (bool, error) {
	saved, err := runAgentSecretInputTUI(stdin, stderr, name+" API Key", nil, func(key string) error {
		var created agentProviderCredential
		if err := client.Do(ctx, http.MethodPost, "/v1/organizations/current/credentials/provider-credentials", map[string]any{
			"provider": provider,
			"label":    name,
			"auth":     map[string]string{"type": "api_key", "api_key": key},
		}, &created); err != nil {
			return api.HumanError(err)
		}
		if created.ID == "" {
			return fmt.Errorf("Dari did not return the saved %s credential", name)
		}
		return nil
	})
	if saved {
		agentStep(stderr, "Connected your "+name+" key")
	}
	return saved, err
}

// putAgentRouter replaces a hosted router's spec and returns the router as
// saved.
func putAgentRouter(ctx context.Context, client *api.Client, routerID string, spec map[string]any) (agentRouter, error) {
	var updated agentRouter
	path := "/v1/organizations/current/routers/" + url.PathEscape(routerID)
	if err := client.Do(ctx, http.MethodPut, path, map[string]any{"spec": spec}, &updated); err != nil {
		return agentRouter{}, api.HumanError(err)
	}
	return updated, nil
}
