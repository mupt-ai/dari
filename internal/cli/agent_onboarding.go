package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/auth"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"gopkg.in/yaml.v3"
)

// agentSetup is a coding agent as dari sets up its routing, with the
// personal subscriptions it can use.
type agentSetup struct {
	agents.Agent
	subscriptions []agentSubscriptionProvider
}

// agentSetups are the agents dari sets up, by launcher name.
var agentSetups = func() map[string]agentSetup {
	setups := map[string]agentSetup{}
	for _, agent := range agentList {
		setup := agentSetup{Agent: agent}
		for _, id := range agent.Subscriptions {
			i := slices.IndexFunc(allSubscriptionProviders, func(provider agentSubscriptionProvider) bool { return provider.id == id })
			setup.subscriptions = append(setup.subscriptions, allSubscriptionProviders[i])
		}
		setups[agent.Name] = setup
	}
	return setups
}()

// plans are the subscriptions that can serve the agent: every plan but one
// limited to another agent, as a Claude Code plan serves only Claude Code.
func (setup agentSetup) plans() []agentSubscriptionProvider {
	return slices.DeleteFunc(slices.Clone(allSubscriptionProviders), func(plan agentSubscriptionProvider) bool {
		return slices.Contains(agentLimitedPlans, plan) && !slices.Contains(setup.Subscriptions, plan.id)
	})
}

// assignAgentRouter moves a coding agent onto a router.
func assignAgentRouter(ctx context.Context, client *api.Client, routerID, codingAgent string) error {
	path := "/v1/organizations/current/routers/" + url.PathEscape(routerID) + "/coding-agents/" + url.PathEscape(codingAgent)
	if err := client.Do(ctx, http.MethodPut, path, nil, nil); err != nil {
		return api.HumanError(err)
	}
	return nil
}

var openAgentBrowser = auth.OpenBrowser

type agentRoutingAccess struct {
	apiURL string
	scope  string
	key    string
}

type agentRouter struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	ClientKey    string   `json:"client_key"`
	IsDefault    bool     `json:"is_default"`
	CodingAgents []string `json:"coding_agents"`
	// EnabledModels are the models in any tier, first-seen order.
	EnabledModels []string `json:"enabled_models"`
	// Spec is the router's whole spec document.
	Spec map[string]any `json:"spec"`
}

// doc is the router's spec as the CLI reads it.
func (router agentRouter) doc() (routerSpecDoc, error) {
	var doc routerSpecDoc
	raw, err := yaml.Marshal(router.Spec)
	if err != nil {
		return doc, err
	}
	return doc, yaml.Unmarshal(raw, &doc)
}

type agentModel struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	// Maker is who made the model, which the picker groups by; Provider is
	// who serves it.
	Maker                string   `json:"maker"`
	Provider             string   `json:"provider"`
	DefaultProvider      string   `json:"default_provider"`
	DefaultThinkingLevel string   `json:"default_thinking_level"`
	SupportedLevels      []string `json:"supported_thinking_levels"`
	SupportsManagedKey   bool     `json:"supports_managed_key"`
}

type agentModelCatalog struct {
	Groups []struct {
		Provider           string       `json:"provider"`
		ProviderLabel      string       `json:"provider_label"`
		SupportsManagedKey bool         `json:"supports_managed_key"`
		Models             []agentModel `json:"models"`
	} `json:"groups"`
}

type agentModelChoice struct {
	ID     string
	Levels []string
	// Source is where the model's requests are paid for; empty uses the
	// model's preferred source.
	Source agentModelSource
}

// How long, and how often, a device-code approval is awaited when no one is
// at the terminal to say it is done.
var (
	agentApprovalWait = 10 * time.Minute
	agentApprovalPoll = 3 * time.Second
)

type agentSubscriptionOAuthStart struct {
	SessionToken     string `json:"session_token"`
	AuthorizationURL string `json:"authorization_url"`
	UserCode         string `json:"user_code,omitempty"`
}

func resolveAgentRoutingAccess(
	ctx context.Context,
	stdin io.Reader,
	stderr io.Writer,
) (agentRoutingAccess, error) {
	apiURL, err := (&globalFlags{}).resolveAPIURL()
	if err != nil {
		return agentRoutingAccess{}, err
	}
	scope, err := agentKeyScope(ctx, apiURL, stdin, stderr)
	if err != nil {
		return agentRoutingAccess{}, err
	}
	key, err := resolveAgentRoutingKeyForScope(ctx, apiURL, scope, stderr)
	if err != nil {
		return agentRoutingAccess{}, err
	}
	return agentRoutingAccess{apiURL: apiURL, scope: scope, key: key}, nil
}

// ensureAgentRouter finds the hosted router an agent routes through: the one
// assigned to it, else the organization's default. `dari setup <agent>`
// (reconfigure) opens the models picker on it first; a router without models
// gets the picker too.
func ensureAgentRouter(
	ctx context.Context,
	agent string,
	access agentRoutingAccess,
	reconfigure bool,
	stdin io.Reader,
	stderr io.Writer,
) (string, error) {
	setup, ok := agentSetups[agent]
	if !ok {
		return "default", nil
	}
	client, err := auth.OrgKeyClient(access.apiURL)
	if err != nil {
		return "", err
	}
	routers, err := listAgentRouters(ctx, client)
	if err != nil {
		return "", err
	}
	target, found := findAgentRouter(routers, func(router agentRouter) bool {
		return slices.Contains(router.CodingAgents, setup.CodingAgent)
	})
	if !found {
		target, found = findAgentRouter(routers, func(router agentRouter) bool { return router.IsDefault })
	}
	if !found {
		return "", errors.New("organization has no default router")
	}
	paid := func() error {
		doc, err := target.doc()
		if err != nil || !doc.paidOnlyByPlans() {
			return err
		}
		plans, err := connectedAgentSubscriptions(ctx, setup.plans())
		if err != nil {
			return err
		}
		return servesSomeModel(setup, target, doc, plans)
	}
	if reconfigure || len(target.EnabledModels) == 0 {
		if !agentInputIsTerminal(stdin) {
			if len(target.EnabledModels) == 0 {
				return "", fmt.Errorf("%s has no models; run `dari setup %s` in a terminal", target.Name, agent)
			}
			return target.ID, paid()
		}
		if err := reconfigureAgentRouter(ctx, client, setup, target, stdin, stderr); err != nil {
			return target.ID, err
		}
		// The picker saved a new spec: check the router as it now is.
		if target, err = fetchAgentRouter(ctx, client, target.ID); err != nil {
			return "", err
		}
	}
	return target.ID, paid()
}

// servesSomeModel fails a launch on a router paid for only by plans when none
// of the connected plans serves any of its models, and says what would.
func servesSomeModel(setup agentSetup, router agentRouter, doc routerSpecDoc, plans []agentSubscriptionProvider) error {
	var ways []string
	for _, model := range doc.models() {
		provider := model.provider()
		if slices.ContainsFunc(plans, func(plan agentSubscriptionProvider) bool { return plan.routerProvider == provider }) {
			return nil
		}
		for _, plan := range setup.plans() {
			way := fmt.Sprintf("connect %s with `dari accounts subscription connect %s`", plan.name, subscriptionAlias(plan.id))
			if plan.routerProvider == provider && !slices.Contains(ways, way) {
				ways = append(ways, way)
			}
		}
	}
	ways = append(ways, fmt.Sprintf("choose other models with `dari setup %s`", setup.Name))
	return fmt.Errorf("no connected plan pays for any model on %s (%s); %s",
		router.Name, strings.Join(router.EnabledModels, ", "), strings.Join(ways, ", or "))
}

// fetchAgentRouter is one of the organization's routers, as saved.
func fetchAgentRouter(ctx context.Context, client *api.Client, id string) (agentRouter, error) {
	routers, err := listAgentRouters(ctx, client)
	if err != nil {
		return agentRouter{}, err
	}
	router, found := findAgentRouter(routers, func(router agentRouter) bool { return router.ID == id })
	if !found {
		return agentRouter{}, fmt.Errorf("router %s is gone", id)
	}
	return router, nil
}

// reconfigureAgentRouter opens the models picker on a router the agent
// already uses, starting from its models, and saves what is chosen as the
// router's one tier. A router with several tiers, a subagents list or a reset
// step is edited as a spec file instead.
func reconfigureAgentRouter(ctx context.Context, client *api.Client, setup agentSetup, router agentRouter, stdin io.Reader, stderr io.Writer) error {
	doc, err := router.doc()
	if err != nil {
		return err
	}
	if len(router.EnabledModels) > 0 && !doc.isOneTier() {
		agentStep(stderr, fmt.Sprintf("%s has several tiers: change it with `dari router get %s --yaml > router.yaml` and `dari router apply router.yaml`", router.Name, router.ID))
		return nil
	}
	models, err := listAgentModels(ctx, client)
	if err != nil {
		return err
	}
	// The Accounts page connects the plans and keys that pay for the models.
	if _, err := (accountsPage{client: client, providers: setup.subscriptions, hosted: true, onboarding: true}).run(ctx, stdin, stderr); err != nil && !errors.Is(err, errAgentChoiceCanceled) {
		return err
	}
	suggestion, err := fetchAgentModelSuggestion(ctx, client, setup.Suggestion)
	if err != nil {
		return err
	}
	current := doc.models()
	defaults, levels := suggestion.modelIDs, map[string][]string(nil)
	if len(current) > 0 {
		defaults, levels = nil, map[string][]string{}
		for _, model := range current {
			defaults = append(defaults, model.ID)
			levels[model.ID] = model.Thinking
			if !slices.ContainsFunc(models, func(m agentModel) bool { return m.ID == model.ID }) {
				models = append(models, agentModel{ID: model.ID, DisplayName: model.ID, Provider: providerOf(model.ID)})
			}
		}
	}
	choices, err := pickAgentModels(ctx, client, stdin, stderr, agentModelPickInput{
		title:             "Choose Models for " + setup.Label,
		intro:             "Checked models are in use.",
		models:            models,
		defaultIDs:        defaults,
		currentLevels:     levels,
		recommendedLevels: suggestion.levels,
	})
	if err != nil {
		return err
	}
	tier := routerSpecStep{Sources: []string{"plan", "key", "managed"}}
	if len(doc.Main) > 0 && len(doc.Main[0].Sources) > 0 {
		tier.Sources = doc.Main[0].Sources
	}
	tier.Models = pickedModels(choices, current)
	spec, err := specWithMain(router.Spec, []routerSpecStep{tier})
	if err != nil {
		return err
	}
	if _, err := putAgentRouter(ctx, client, router.ID, spec); err != nil {
		return err
	}
	agentStep(stderr, router.Name+" updated")
	return nil
}

// agentModelPickInput is what the models picker starts from.
type agentModelPickInput struct {
	title string
	// intro is the picker's first note line.
	intro  string
	models []agentModel
	// defaultIDs are the models checked when the picker opens.
	defaultIDs        []string
	currentLevels     map[string][]string
	recommendedLevels map[string][]string
}

// pickAgentModels runs the models picker until the user finishes. Esc on the
// models asks before leaving setup.
func pickAgentModels(
	ctx context.Context,
	client *api.Client,
	stdin io.Reader,
	stderr io.Writer,
	in agentModelPickInput,
) ([]agentModelChoice, error) {
	for {
		routing, err := autoroutingAllowed(ctx, client)
		if err != nil {
			return nil, err
		}
		note := []string{in.intro + " Dari picks among the checked models."}
		if !routing {
			offer := "`dari accounts` for auto-routing ($20/mo)."
			if agentInputIsTerminal(stdin) {
				offer = "Press a for auto-routing ($20/mo)."
			}
			note = []string{in.intro + " Switch with /model.", offer}
		}
		choices, err := selectAgentModels(stdin, stderr, in.title, note, !routing, in.models, in.defaultIDs, in.currentLevels, in.recommendedLevels, nil)
		if errors.Is(err, errAgentWantsAutorouting) {
			// Esc on the auto-routing page comes back to the models.
			if _, err := getAutorouting(ctx, client, stdin, stderr); err != nil && !errors.Is(err, errAgentChoiceCanceled) {
				return nil, err
			}
			continue
		}
		if errors.Is(err, errAgentChoiceCanceled) {
			leave, err := runAgentChoiceTUI(stdin, stderr, "Leave Setup?", []string{"Nothing is saved yet."}, []agentChoiceOption{{label: "Keep Choosing"}, {label: "Leave Setup"}})
			if (err == nil && leave == 0) || errors.Is(err, errAgentChoiceCanceled) {
				continue
			}
			if err == nil {
				err = errAgentQuit
			}
			return nil, err
		}
		if err != nil {
			return nil, err
		}
		return choices, nil
	}
}

// connectedAgentSubscriptions are the providers whose personal subscription
// the user has connected on this computer's gateway, where plans live.
func connectedAgentSubscriptions(ctx context.Context, providers []agentSubscriptionProvider) ([]agentSubscriptionProvider, error) {
	plans, _, err := computerSubscriptions(ctx, io.Discard)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(slices.Clone(providers), func(provider agentSubscriptionProvider) bool {
		return !slices.ContainsFunc(plans, func(plan subscriptionCredential) bool {
			return plan.OAuthProvider == provider.id
		})
	}), nil
}

// connectAgentPersonalSubscription connects another subscription, or
// reconnects the one named by credentialName when it is non-empty.
func connectAgentPersonalSubscription(
	ctx context.Context,
	provider agentSubscriptionProvider,
	client *api.Client,
	stdin io.Reader,
	stderr io.Writer,
	credentialName string,
) error {
	_, err := connectSubscription(ctx, provider, client, stdin, stderr, credentialName, provider.name+" subscription connected")
	return err
}

// connectSubscription is connectAgentPersonalSubscription where done, when
// set, is the line printed once it is connected. It returns the plan the
// sign-in connected.
func connectSubscription(
	ctx context.Context,
	provider agentSubscriptionProvider,
	client *api.Client,
	stdin io.Reader,
	stderr io.Writer,
	credentialName string,
	done string,
) (subscriptionCredential, error) {
	body := map[string]any{"provider": provider.id}
	note := subscriptionTerms[provider.id]
	if provider == codexSubscription {
		signIn, err := chooseChatGPTSignIn(ctx, stdin, stderr)
		if err != nil {
			return subscriptionCredential{}, err
		}
		body["sign_in"] = signIn.id
		note = signIn.terms
	}
	if note != "" {
		if agentInputIsTerminal(stderr) {
			note = ansiGray + note + ansiReset
		}
		agentPrintln(stderr, note)
	}
	if credentialName != "" {
		body["credential_name"] = credentialName
	}
	var started agentSubscriptionOAuthStart
	if err := client.Do(
		ctx,
		http.MethodPost,
		"/v1/organizations/current/credentials/oauth/sessions",
		body,
		&started,
	); err != nil {
		return subscriptionCredential{}, api.HumanError(err)
	}
	if strings.TrimSpace(started.SessionToken) == "" || strings.TrimSpace(started.AuthorizationURL) == "" {
		return subscriptionCredential{}, fmt.Errorf("Dari returned an incomplete %s authorization session", provider.name)
	}

	if strings.TrimSpace(started.UserCode) != "" {
		return connectAgentDeviceCodeSubscription(ctx, provider, client, stdin, stderr, started, done)
	}
	if provider.deviceCode {
		return subscriptionCredential{}, fmt.Errorf("Dari returned a %s authorization session without a device code", provider.name)
	}
	if redirect, ok := loopbackRedirect(started.AuthorizationURL); ok {
		return connectLoopbackSubscription(ctx, provider, client, stdin, stderr, started, redirect, done)
	}

	opened := openAgentBrowser(started.AuthorizationURL)
	if agentInputIsTerminal(stdin) {
		authorizationResponse, err := runAgentCodeInputTUI(provider, stdin, stderr, started.AuthorizationURL, opened)
		if err != nil {
			return subscriptionCredential{}, err
		}
		return completeAgentPersonalSubscription(ctx, provider, client, stderr, started.SessionToken, authorizationResponse, done)
	}

	writeAgentOAuthInstructions(provider, stderr, started.AuthorizationURL, opened)
	if provider.pastedKey {
		fmt.Fprintf(stderr, "Paste your %s key: ", provider.name)
	} else {
		fmt.Fprintf(stderr, "After approving, paste the authorization code %s shows: ", provider.vendor)
	}
	authorizationResponse, err := readAgentLine(stdin)
	if err != nil {
		return subscriptionCredential{}, fmt.Errorf("read %s authorization code: %w", provider.name, err)
	}
	return completeAgentPersonalSubscription(ctx, provider, client, stderr, started.SessionToken, authorizationResponse, done)
}

func connectAgentDeviceCodeSubscription(
	ctx context.Context,
	provider agentSubscriptionProvider,
	client *api.Client,
	stdin io.Reader,
	stderr io.Writer,
	started agentSubscriptionOAuthStart,
	done string,
) (subscriptionCredential, error) {
	opened := openAgentBrowser(started.AuthorizationURL)
	var connected subscriptionCredential
	complete := func() error {
		var err error
		connected, err = completeAgentPersonalSubscriptionQuietly(ctx, client, started.SessionToken, "")
		if err == nil && done != "" {
			agentStep(stderr, done)
		}
		return err
	}
	pending := func(err error) bool {
		return err != nil && strings.HasPrefix(err.Error(), provider.vendor+" approval is still pending.")
	}
	if agentInputIsTerminal(stdin) {
		err := runAgentDeviceCodeTUI(provider, stdin, stderr, started.AuthorizationURL, started.UserCode, opened, func() (bool, error) {
			// The result is reported after the prompt is erased.
			var err error
			connected, err = completeAgentPersonalSubscriptionQuietly(ctx, client, started.SessionToken, "")
			return pending(err), err
		})
		if err != nil {
			return connected, err
		}
		if done != "" {
			agentStep(stderr, done)
		}
		return connected, nil
	}
	writeAgentOAuthInstructions(provider, stderr, started.AuthorizationURL, opened)
	fmt.Fprintf(stderr, "Enter this code at %s: %s\n", provider.vendor, started.UserCode)
	for {
		fmt.Fprintln(stderr, "After approving access, press Enter here to finish connecting.")
		if _, err := readAgentLine(stdin); err != nil {
			if !errors.Is(err, io.EOF) {
				return connected, fmt.Errorf("read %s approval: %w", provider.name, err)
			}
			// No one is here to press Enter (an agent or a script): wait for
			// the approval instead.
			fmt.Fprintf(stderr, "Waiting for the approval at %s (up to %s).\n", provider.vendor, agentApprovalWait)
			deadline := time.Now().Add(agentApprovalWait)
			for {
				err := complete()
				if !pending(err) {
					return connected, err
				}
				if time.Now().After(deadline) {
					return connected, fmt.Errorf("%s approval did not arrive in %s; run the command again", provider.vendor, agentApprovalWait)
				}
				select {
				case <-ctx.Done():
					return connected, ctx.Err()
				case <-time.After(agentApprovalPoll):
				}
			}
		}
		err := complete()
		if pending(err) {
			fmt.Fprintln(stderr, err)
			continue
		}
		return connected, err
	}
}

// loopbackRedirect is the 127.0.0.1 address a sign-in returns to, as its
// authorization URL names it: the CLI listens there for the provider's
// redirect, as for ChatGPT.
func loopbackRedirect(authorizationURL string) (string, bool) {
	parsed, err := url.Parse(authorizationURL)
	if err != nil {
		return "", false
	}
	redirect, err := url.Parse(parsed.Query().Get("redirect_uri"))
	if err != nil || redirect.Scheme != "http" || redirect.Hostname() != "127.0.0.1" || redirect.Port() == "" {
		return "", false
	}
	return redirect.String(), true
}

// connectLoopbackSubscription opens the provider's sign-in and listens on its
// loopback redirect, and hands the address the browser lands on to Dari. A
// browser on another machine, or a port another sign-in holds, falls back to
// the user pasting that address.
func connectLoopbackSubscription(
	ctx context.Context,
	provider agentSubscriptionProvider,
	client *api.Client,
	stdin io.Reader,
	stderr io.Writer,
	started agentSubscriptionOAuthStart,
	redirect string,
	done string,
) (subscriptionCredential, error) {
	listener, listenErr := auth.ListenCallback(redirect, "Connected "+provider.name)
	if listener != nil {
		defer listener.Close()
	}
	note := ""
	if listenErr != nil {
		// Codex CLI's own sign-in, for one, listens on ChatGPT's port.
		note = "Another sign-in is using " + redirect + ". Finish or cancel it, or paste the address the browser ends on."
	}
	opened := openAgentBrowser(started.AuthorizationURL)
	var result auth.CallbackResult
	var err error
	if agentInputIsTerminal(stdin) && agentInputIsTerminal(stderr) && loginInputPolling {
		ui := &browserLoginUI{stdin: stdin, stderr: stderr, subtitle: "Connect " + provider.name, title: "Continue with " + provider.name, note: note}
		result, err = ui.wait(ctx, started.AuthorizationURL, opened, func(waitCtx context.Context) (auth.CallbackResult, error) {
			if listener == nil {
				<-waitCtx.Done()
				return auth.CallbackResult{}, waitCtx.Err()
			}
			return listener.Wait(waitCtx, agentApprovalWait)
		})
		ui.close()
	} else {
		writeAgentOAuthInstructions(provider, stderr, started.AuthorizationURL, opened)
		if note != "" {
			fmt.Fprintln(stderr, note)
		}
		fmt.Fprintf(stderr, "Continue with %s in your browser. If it can't reach this computer, paste the address it ends on.\n", provider.name)
		if listener != nil {
			result, err = listener.WaitOrInput(ctx, stdin, agentApprovalWait)
		} else {
			var line string
			if line, err = readAgentLine(stdin); err == nil {
				result, err = auth.ParseCallbackURL(line)
			}
		}
	}
	if err != nil {
		return subscriptionCredential{}, fmt.Errorf("connect %s: %w", provider.name, err)
	}
	if result.Error != "" {
		return subscriptionCredential{}, fmt.Errorf("%s did not connect: %s", provider.name, result.Error)
	}
	return completeAgentPersonalSubscription(ctx, provider, client, stderr, started.SessionToken, result.URL, done)
}

func completeAgentPersonalSubscription(
	ctx context.Context,
	provider agentSubscriptionProvider,
	client *api.Client,
	stderr io.Writer,
	sessionToken string,
	authorizationResponse string,
	done string,
) (subscriptionCredential, error) {
	if strings.TrimSpace(authorizationResponse) == "" {
		return subscriptionCredential{}, fmt.Errorf("%s authorization was not completed", provider.name)
	}
	connected, err := completeAgentPersonalSubscriptionQuietly(ctx, client, sessionToken, authorizationResponse)
	if err != nil {
		return connected, err
	}
	if done != "" {
		agentStep(stderr, done)
	}
	return connected, nil
}

func completeAgentPersonalSubscriptionQuietly(ctx context.Context, client *api.Client, sessionToken, authorizationResponse string) (subscriptionCredential, error) {
	var connected subscriptionCredential
	if err := client.Do(
		ctx,
		http.MethodPost,
		"/v1/organizations/current/credentials/oauth/sessions/complete",
		map[string]string{
			"session_token":          sessionToken,
			"authorization_response": authorizationResponse,
		},
		&connected,
	); err != nil {
		return connected, api.HumanError(err)
	}
	return connected, nil
}

func writeAgentOAuthInstructions(provider agentSubscriptionProvider, stderr io.Writer, authorizationURL string, opened bool) {
	if opened {
		fmt.Fprintf(stderr, "Opened %s login in your browser. If it did not open, visit:\n  %s\n", provider.name, authorizationURL)
	} else {
		fmt.Fprintf(stderr, "Open this URL to connect your %s subscription:\n  %s\n", provider.name, authorizationURL)
	}
}

func readAgentLine(stdin io.Reader) (string, error) {
	var line strings.Builder
	for {
		var chunk [1]byte
		n, readErr := stdin.Read(chunk[:])
		if n > 0 {
			if chunk[0] == '\n' {
				return line.String(), nil
			}
			line.WriteByte(chunk[0])
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) && line.Len() > 0 {
				return line.String(), nil
			}
			return "", readErr
		}
	}
}

func listAgentRouters(ctx context.Context, client *api.Client) ([]agentRouter, error) {
	var listed struct {
		Routers []agentRouter `json:"routers"`
	}
	if err := client.Do(ctx, http.MethodGet, "/v1/organizations/current/routers", nil, &listed); err != nil {
		return nil, api.HumanError(err)
	}
	return listed.Routers, nil
}

func findAgentRouter(
	routers []agentRouter,
	match func(agentRouter) bool,
) (agentRouter, bool) {
	for _, router := range routers {
		if match(router) {
			return router, true
		}
	}
	return agentRouter{}, false
}

func fetchAgentModelCatalog(ctx context.Context, client *api.Client) (agentModelCatalog, error) {
	var catalog agentModelCatalog
	if err := client.Do(
		ctx,
		http.MethodGet,
		"/v1/organizations/current/routers/model-catalog",
		nil,
		&catalog,
	); err != nil {
		return agentModelCatalog{}, api.HumanError(err)
	}
	return catalog, nil
}

func listAgentModels(ctx context.Context, client *api.Client) ([]agentModel, error) {
	catalog, err := fetchAgentModelCatalog(ctx, client)
	if err != nil {
		return nil, err
	}
	models := []agentModel{}
	for _, group := range catalog.Groups {
		if !group.SupportsManagedKey {
			continue
		}
		for _, model := range group.Models {
			if !model.SupportsManagedKey {
				continue
			}
			models = append(models, model)
		}
	}
	sort.SliceStable(models, func(i, j int) bool {
		return strings.ToLower(models[i].DisplayName) < strings.ToLower(models[j].DisplayName)
	})
	return models, nil
}

// selectAgentModels asks which models the router uses; note explains them
// under the title. With offerAutorouting, pressing a returns
// errAgentWantsAutorouting.
func selectAgentModels(
	stdin io.Reader,
	stderr io.Writer,
	title string,
	note []string,
	offerAutorouting bool,
	models []agentModel,
	defaults []string,
	currentLevels map[string][]string,
	recommendedLevels map[string][]string,
	sources map[string][]agentModelSource,
) ([]agentModelChoice, error) {
	if agentInputIsTerminal(stdin) {
		return runAgentPicker(stdin, stderr, title, note, offerAutorouting, models, defaults, currentLevels, recommendedLevels, sources)
	}
	return selectAgentModelsByNumber(stdin, stderr, title, note, models, defaults, currentLevels, recommendedLevels)
}

func selectAgentModelsByNumber(
	stdin io.Reader,
	stderr io.Writer,
	title string,
	note []string,
	models []agentModel,
	defaults []string,
	currentLevels map[string][]string,
	recommendedLevels map[string][]string,
) ([]agentModelChoice, error) {
	byID := make(map[string]agentModel, len(models))
	for _, model := range models {
		byID[model.ID] = model
	}

	fmt.Fprintf(stderr, "\n%s\n", title)
	for _, line := range note {
		fmt.Fprintln(stderr, line)
	}
	fmt.Fprintln(stderr)
	for i, model := range models {
		mark := " "
		if slices.Contains(defaults, model.ID) {
			mark = "x"
		}
		fmt.Fprintf(stderr, "  %2d. [%s] %s\n", i+1, mark, model.DisplayName)
	}
	fmt.Fprintln(stderr, "\nEnter model numbers separated by commas, or press Enter to keep the checked models.")
	fmt.Fprint(stderr, "> ")

	// Read via readAgentLine so unconsumed stdin still reaches the agent
	// process launched after setup.
	line, readErr := readAgentLine(stdin)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return nil, fmt.Errorf("read model selection: %w", readErr)
	}
	input := strings.TrimSpace(line)
	if input == "" {
		if len(defaults) == 0 {
			return nil, errors.New("at least one model must be selected")
		}
		choices := make([]agentModelChoice, 0, len(defaults))
		for _, id := range defaults {
			choices = append(choices, agentModelChoice{
				ID:     id,
				Levels: defaultLevelsFor(byID[id], currentLevels[id], recommendedLevels[id]),
			})
		}
		return choices, nil
	}

	chosen := []agentModelChoice{}
	for _, raw := range strings.Split(input, ",") {
		index, err := strconv.Atoi(strings.TrimSpace(raw))
		if err != nil || index < 1 || index > len(models) {
			return nil, fmt.Errorf("invalid model number %q", strings.TrimSpace(raw))
		}
		model := models[index-1]
		if !slices.ContainsFunc(chosen, func(choice agentModelChoice) bool { return choice.ID == model.ID }) {
			chosen = append(chosen, agentModelChoice{
				ID:     model.ID,
				Levels: defaultLevelsFor(model, currentLevels[model.ID], recommendedLevels[model.ID]),
			})
		}
	}
	if len(chosen) == 0 {
		return nil, errors.New("at least one model must be selected")
	}
	return chosen, nil
}

func defaultLevelsFor(model agentModel, current, recommended []string) []string {
	if len(current) > 0 {
		return append([]string(nil), current...)
	}
	if len(recommended) > 0 {
		return append([]string(nil), recommended...)
	}
	if model.DefaultThinkingLevel != "" {
		return []string{model.DefaultThinkingLevel}
	}
	if len(model.SupportedLevels) > 0 {
		return []string{model.SupportedLevels[0]}
	}
	return nil
}

type agentPickerRow struct {
	model       agentModel
	levelOpts   []string
	recommended map[string]bool
	checked     map[string]bool
	selected    bool
	// sources are where the model can be paid for, preferred first; source
	// indexes the chosen one.
	sources []agentModelSource
	source  int
	// note shows under the model on the payment page, such as the role a
	// template pins it to.
	note string
}

func (row *agentPickerRow) checkedLevels() []string {
	levels := []string{}
	for _, level := range row.levelOpts {
		if row.checked[level] {
			levels = append(levels, level)
		}
	}
	return levels
}

func (row *agentPickerRow) recommendedLevels() []string {
	levels := make([]string, 0, len(row.recommended))
	for _, level := range row.levelOpts {
		if row.recommended[level] {
			levels = append(levels, level)
		}
	}
	return levels
}

func (row *agentPickerRow) usesRecommended() bool {
	if len(row.recommended) == 0 {
		return false
	}
	levels := row.checkedLevels()
	if len(levels) != len(row.recommended) {
		return false
	}
	for _, level := range levels {
		if !row.recommended[level] {
			return false
		}
	}
	return true
}

type agentPickerState struct {
	rows []agentPickerRow
	// cursor indexes items(): the models, an open model's thinking levels
	// and payment, then Continue.
	cursor int
	// open is the model whose thinking levels and payment show beneath it,
	// or -1.
	open int
	// warning shows by Continue when there is nothing to continue with.
	warning string
	// paying is the second page: how each chosen model is paid for.
	paying bool
	// quit is set when the picker was left with q or ctrl+c, which leaves the
	// command, rather than with esc, which goes back.
	quit bool
	// fixed is a template's picker: its models can't change, so it opens on
	// the payment page, shows every model there, and esc leaves.
	fixed bool
	// action is the row whose connect or add-key choice enter picked, or -1.
	action int
	// width is the page's width, which the payment page wraps its choices
	// to; 0 is no limit.
	width int
}

// agentPickerItem is one line the cursor can rest on.
type agentPickerItem struct {
	kind  string // "model", "level", "source", or "continue"
	row   int
	index int
}

func (p *agentPickerState) items() []agentPickerItem {
	items := []agentPickerItem{}
	for i, row := range p.rows {
		if p.paying {
			// A template's page reaches every model, so one whose only way to
			// pay is a setup step can still run it.
			if row.selected && (len(row.sources) > 1 || p.fixed) {
				items = append(items, agentPickerItem{kind: "source", row: i})
			}
			continue
		}
		items = append(items, agentPickerItem{kind: "model", row: i})
		if i != p.open {
			continue
		}
		for j := range row.levelOpts {
			items = append(items, agentPickerItem{kind: "level", row: i, index: j})
		}
	}
	return append(items, agentPickerItem{kind: "continue", row: -1})
}

// needsPaying reports whether a chosen model can be paid for more than one way.
func (p *agentPickerState) needsPaying() bool {
	return slices.ContainsFunc(p.rows, func(row agentPickerRow) bool { return row.selected && len(row.sources) > 1 })
}

// cursorOn moves the cursor to row's model line.
func (p *agentPickerState) cursorOn(row int) {
	p.cursor = slices.IndexFunc(p.items(), func(item agentPickerItem) bool { return item.kind == "model" && item.row == row })
}

// openRow shows a model's thinking levels and payment beneath it.
func (p *agentPickerState) openRow(row int) {
	p.closeRow()
	p.open = row
	p.cursorOn(row)
}

// closeRow hides the open model's details, giving it its default levels
// back if none were left checked.
func (p *agentPickerState) closeRow() {
	if p.open < 0 {
		return
	}
	row := &p.rows[p.open]
	if len(row.levelOpts) > 0 && len(row.checkedLevels()) == 0 {
		row.checked = map[string]bool{}
		for _, level := range defaultLevelsFor(row.model, nil, row.recommendedLevels()) {
			row.checked[level] = true
		}
	}
	closed := p.open
	p.open = -1
	p.cursorOn(closed)
}

func newAgentPickerState(
	models []agentModel,
	defaults []string,
	currentLevels map[string][]string,
	recommendedLevels map[string][]string,
	sources map[string][]agentModelSource,
) *agentPickerState {
	state := &agentPickerState{rows: make([]agentPickerRow, 0, len(models)), open: -1, action: -1}
	for _, model := range models {
		row := newAgentPickerRow(model, currentLevels[model.ID], recommendedLevels[model.ID])
		row.selected = slices.Contains(defaults, model.ID)
		row.sources = sources[model.ID]
		state.rows = append(state.rows, row)
	}
	// Models are shown under their maker, makers in the order they first
	// appear.
	order := []string{}
	for _, row := range state.rows {
		if maker := agentModelMaker(row.model); !slices.Contains(order, maker) {
			order = append(order, maker)
		}
	}
	slices.SortStableFunc(state.rows, func(a, b agentPickerRow) int {
		return slices.Index(order, agentModelMaker(a.model)) - slices.Index(order, agentModelMaker(b.model))
	})
	return state
}

func newAgentPickerRow(model agentModel, current, recommended []string) agentPickerRow {
	row := agentPickerRow{
		model:       model,
		recommended: make(map[string]bool, len(recommended)),
		checked:     map[string]bool{},
	}
	for _, level := range recommended {
		row.recommended[level] = true
	}
	initial := defaultLevelsFor(model, current, recommended)
	for _, levels := range [][]string{model.SupportedLevels, initial, recommended} {
		for _, level := range levels {
			if level != "" && !slices.Contains(row.levelOpts, level) {
				row.levelOpts = append(row.levelOpts, level)
			}
		}
	}
	for _, level := range initial {
		row.checked[level] = true
	}
	return row
}

func (p *agentPickerState) selectedCount() int {
	count := 0
	for _, row := range p.rows {
		if row.selected {
			count++
		}
	}
	return count
}

func (p *agentPickerState) choices() []agentModelChoice {
	choices := make([]agentModelChoice, 0, p.selectedCount())
	for _, row := range p.rows {
		if row.selected {
			choice := agentModelChoice{ID: row.model.ID, Levels: row.checkedLevels()}
			if len(row.sources) > 0 {
				choice.Source = row.sources[row.source]
			}
			choices = append(choices, choice)
		}
	}
	return choices
}

// handleKey moves the cursor or acts on the line under it. On the first
// page enter chooses a model or a thinking level, → opens a model's levels
// and ← closes them; on the second, ← → choose how a model is paid for.
// Continue on the first page goes on to the second when a chosen model can
// be paid for more than one way, and finishes otherwise.
func (p *agentPickerState) handleKey(key string) (done, canceled bool) {
	items := p.items()
	p.cursor = min(max(p.cursor, 0), len(items)-1)
	item := items[p.cursor]
	switch key {
	case "up", "k":
		p.cursor = max(p.cursor-1, 0)
	case "down", "j":
		p.cursor = min(p.cursor+1, len(items)-1)
	case "right", "l", "left", "h":
		forward := key == "right" || key == "l"
		switch {
		case item.kind == "source":
			row := &p.rows[item.row]
			if forward {
				row.source = min(row.source+1, len(row.sources)-1)
			} else {
				row.source = max(row.source-1, 0)
			}
		case forward && item.kind == "model" && item.row != p.open && len(p.rows[item.row].levelOpts) > 1:
			p.openRow(item.row)
		case !forward:
			p.closeRow()
		}
	case "enter", " ":
		p.warning = ""
		switch item.kind {
		case "model":
			p.rows[item.row].selected = !p.rows[item.row].selected
		case "level":
			row := &p.rows[item.row]
			level := row.levelOpts[item.index]
			row.checked[level] = !row.checked[level]
		case "source":
			// Each model is paid for on its own, even within one provider.
			row := &p.rows[item.row]
			if row.sources[row.source].action() {
				p.action = item.row
				return true, false
			}
			row.source = (row.source + 1) % len(row.sources)
		case "continue":
			if p.selectedCount() == 0 {
				p.warning = "Choose at least one model."
				return false, false
			}
			for _, row := range p.rows {
				if row.selected && len(row.sources) > 0 && row.sources[row.source].action() {
					p.warning = row.model.DisplayName + ": press enter to " + row.sources[row.source].label + ", or choose another option."
					return false, false
				}
			}
			p.closeRow()
			if !p.paying && p.needsPaying() {
				p.paying, p.cursor = true, 0
				return false, false
			}
			return true, false
		}
	case "esc":
		switch {
		case p.open >= 0:
			p.closeRow()
		case p.paying && !p.fixed:
			p.paying, p.cursor = false, 0
		default:
			return false, true
		}
	case "quit":
		p.quit = true
		return false, true
	}
	return false, false
}

// agentModelSuggestion is one recommended model set from the backend — the
// same list the frontend suggestion picker shows.
type agentModelSuggestion struct {
	modelIDs []string
	levels   map[string][]string
}

// fetchAgentModelSuggestion returns the named suggestion from the shared
// backend config so the CLI never hardcodes its own recommendations.
func fetchAgentModelSuggestion(
	ctx context.Context,
	client *api.Client,
	suggestionID string,
) (agentModelSuggestion, error) {
	var payload struct {
		Suggestions []struct {
			ID       string              `json:"id"`
			ModelIDs []string            `json:"model_ids"`
			Models   map[string][]string `json:"models"`
		} `json:"suggestions"`
	}
	if err := client.Do(
		ctx,
		http.MethodGet,
		"/v1/organizations/current/routers/model-suggestions",
		nil,
		&payload,
	); err != nil {
		return agentModelSuggestion{}, api.HumanError(err)
	}
	for _, suggestion := range payload.Suggestions {
		if suggestion.ID != suggestionID {
			continue
		}
		modelIDs := append([]string(nil), suggestion.ModelIDs...)
		if len(modelIDs) == 0 {
			modelIDs = make([]string, 0, len(suggestion.Models))
			for modelID := range suggestion.Models {
				modelIDs = append(modelIDs, modelID)
			}
			sort.Strings(modelIDs)
		}
		return agentModelSuggestion{
			modelIDs: modelIDs,
			levels:   suggestion.Models,
		}, nil
	}
	return agentModelSuggestion{}, fmt.Errorf(
		"no %q model suggestion is configured on the backend", suggestionID,
	)
}
