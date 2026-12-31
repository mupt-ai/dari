package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"slices"
	"sort"
	"strings"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/inference"
	"gopkg.in/yaml.v3"
)

// agentGateway is the standalone gateway a launch routes through, nil when
// it runs connected to the user's Dari account. Signed out with nothing on
// this computer to run on yet, a launch in a terminal first asks whether to
// sign in: choosing to returns nil, and the hosted launch signs in. Once this
// computer has a plan or key, nobody is asked again.
func agentGateway(ctx context.Context, stdin io.Reader, stderr io.Writer) (*gatewayConfig, error) {
	gw, err := standaloneGateway()
	if gw == nil || err != nil || !gw.local || !agentInputIsTerminal(stdin) {
		return gw, err
	}
	if err := gw.ensure(ctx, stderr); err != nil {
		return nil, err
	}
	if _, err := routerModels(ctx, gw.url, gw.key, ""); !errors.Is(err, errNoProviderCredentials) {
		return gw, nil
	}
	choice, err := runAgentRootChoiceTUI(stdin, stderr, "Sign In to Dari?", nil, []agentChoiceOption{
		{label: "Sign In", note: "Recommended", description: "Your routers, Dari credits, and your team's Activity."},
		{label: "Use This Computer's Accounts", description: "Only plans and API keys you connect here. Sign in later with `dari auth login`."},
	})
	if err != nil {
		return nil, err
	}
	if choice == 0 {
		return nil, nil
	}
	return gw, nil
}

// localProviderKeys are the provider API keys the Accounts page saves for a
// local gateway, by the environment variable the gateway reads: one for each
// provider in gatewayCatalogProviders, so every model the picker offers can
// be served, and the gateways that also serve open-weights models.
var localProviderKeys = []struct{ name, article, env string }{
	{"Anthropic", "an", "ANTHROPIC_API_KEY"},
	{"OpenAI", "an", "OPENAI_API_KEY"},
	{"DeepSeek", "a", "DEEPSEEK_API_KEY"},
	{"xAI", "an", "XAI_API_KEY"},
	{"Meta", "a", "META_API_KEY"},
	{"Fireworks", "a", "FIREWORKS_API_KEY"},
	{"Google", "a", "GEMINI_API_KEY"},
	{"OpenCode Go", "an", "OPENCODE_API_KEY"},
	{"OpenRouter", "an", "OPENROUTER_API_KEY"},
	{"Vercel AI Gateway", "a", "AI_GATEWAY_API_KEY"},
}

// localProviderKeyID is the provider ID of a localProviderKeys name, as
// `dari accounts key` takes it: "OpenCode Go" is opencode-go.
func localProviderKeyID(name string) string {
	return strings.ToLower(strings.ReplaceAll(name, " ", "-"))
}

// allSubscriptionProviders are the plans `dari accounts` offers; it is not
// tied to one agent.
var allSubscriptionProviders = []agentSubscriptionProvider{codexSubscription, claudeSubscription, grokSubscription, museSubscription, opencodeGoSubscription, vercelTokenPassSubscription}

// saveLocalGateway saves a local gateway's settings and restarts it to serve
// them.
func saveLocalGateway(ctx context.Context, gw *gatewayConfig, stderr io.Writer) error {
	previous, saved, err := gateway.Load()
	if err != nil {
		return err
	}
	wasRunning := gateway.Healthy(ctx)
	if err := gateway.Save(gw.settings); err != nil {
		return err
	}
	if err := gateway.Restart(ctx, gw.settings, cliVersion); err != nil {
		// A change the gateway refuses, such as a rejected API key, is not
		// kept: the settings before it are restored, and a gateway that was
		// running is started again on them, since the refused one has exited.
		if saved {
			if restoreErr := gateway.Save(previous); restoreErr == nil {
				gw.settings = previous
				if wasRunning {
					_ = gateway.EnsureRunning(ctx, previous, cliVersion, func(string) {})
				}
			}
		}
		return fmt.Errorf("not saved: %w", err)
	}
	return gw.ensure(ctx, stderr)
}

// gatewayAgentModels lists the models a launch's gateway router serves. When
// no account can serve them yet, it opens the Accounts page first. The
// gateway's default router chooses its models on the first launch, and on
// each `dari setup <agent>`.
func gatewayAgentModels(ctx context.Context, gw *gatewayConfig, baseURL string, launch agentLaunch, stdin io.Reader, stderr io.Writer) (agents.Models, error) {
	if err := gw.ensure(ctx, stderr); err != nil {
		return agents.Models{}, err
	}
	if err := offerReconnect(ctx, gatewayClient(gw), stdin, stderr); err != nil {
		return agents.Models{}, err
	}
	terminal := agentInputIsTerminal(stdin)
	models, err := routerModels(ctx, baseURL, gw.key, launch.name)
	nothingServed := errors.Is(err, errNoProviderCredentials)
	if err != nil && !nothingServed {
		return agents.Models{}, err
	}
	// With nothing served, or on a router from a spec file or template,
	// whose every model matters, show what each missing model needs and
	// connect it here.
	if terminal && (nothingServed || baseURL != gw.url) {
		models, err = connectGatewayMissing(ctx, gw, baseURL, launch, stdin, stderr)
	}
	if errors.Is(err, errNoProviderCredentials) {
		return agents.Models{}, gatewayNothingServedError(ctx, gw, baseURL, launch.name, err)
	}
	if err != nil {
		return agents.Models{}, err
	}
	if baseURL != gw.url || !terminal || !(gw.local || launch.reconfigure) {
		return models, nil
	}
	if !launch.reconfigure {
		if chosen, chosenErr := gatewayDefaultChosen(ctx, gw); chosenErr != nil || chosen {
			return models, nil
		}
	}
	if err := chooseGatewayModels(ctx, gw, stdin, stderr); err != nil {
		return agents.Models{}, err
	}
	// The models just chosen are wanted: connect what they still need.
	models, err = connectGatewayMissing(ctx, gw, baseURL, launch, stdin, stderr)
	if errors.Is(err, errNoProviderCredentials) {
		return agents.Models{}, gatewayNothingServedError(ctx, gw, baseURL, launch.name, err)
	}
	return models, err
}

// gatewayNothingServedError says which accounts or keys would serve the
// router's models, for a launch with no terminal to connect them in.
func gatewayNothingServedError(ctx context.Context, gw *gatewayConfig, baseURL, agent string, err error) error {
	_, missing, missingErr := fetchGatewayMissing(ctx, gw, baseURL, agent, nil)
	if missingErr != nil {
		return err
	}
	lines := gatewayMissingLines(missing)
	if len(lines) == 0 {
		return err
	}
	return errors.New(strings.Join(lines, "\n"))
}

// gatewayDefaultChosen reports whether the gateway's default router is a
// saved spec, not its built-in default.
func gatewayDefaultChosen(ctx context.Context, gw *gatewayConfig) (bool, error) {
	var listed struct {
		Routers []struct {
			ID     string `json:"id"`
			Source string `json:"source"`
		} `json:"routers"`
	}
	if err := gatewayRouterClient(gw).Do(ctx, http.MethodGet, "/v1/routers", nil, &listed); err != nil {
		return false, gatewayRouterError(err)
	}
	for _, router := range listed.Routers {
		if router.ID == "default" {
			return router.Source != "default", nil
		}
	}
	return false, nil
}

// gatewayRouterID is the gateway router baseURL names: the default router at
// the gateway's own URL, another at /<id>.
func gatewayRouterID(gw *gatewayConfig, baseURL string) string {
	if id := strings.TrimPrefix(baseURL, gw.url+"/"); id != baseURL && id != "" {
		return id
	}
	return "default"
}

// fetchGatewayRouterSpec is the spec the gateway serves for a router, as YAML
// text and as read.
func fetchGatewayRouterSpec(ctx context.Context, gw *gatewayConfig, id string) (string, routerSpecDoc, error) {
	var text []byte
	var doc routerSpecDoc
	if err := gatewayRouterClient(gw).Do(ctx, http.MethodGet, gatewayRouterPath(id), nil, &text); err != nil {
		return "", doc, gatewayRouterError(err)
	}
	if err := yaml.Unmarshal(text, &doc); err != nil {
		return "", doc, fmt.Errorf("read router %s: %w", id, err)
	}
	return string(text), doc, nil
}

// gatewayCatalogProviders are the providers the gateway model picker offers:
// those in the gateway's bundled catalog that take a subscription or one API
// key.
const gatewayCatalogProviders = "anthropic,openai,deepseek,xai,meta,fireworks,google"

// chooseGatewayModels opens the model picker over the gateway's catalog and
// saves the choice as the default router's first tier, served from plans then
// keys, with an optional local model as its last tier. The rest of the spec
// stays as it was.
func chooseGatewayModels(ctx context.Context, gw *gatewayConfig, stdin io.Reader, stderr io.Writer) error {
	if err := gw.ensure(ctx, stderr); err != nil {
		return err
	}
	text, spec, err := fetchGatewayRouterSpec(ctx, gw, "default")
	if err != nil {
		return err
	}
	var current []routerSpecModel
	for _, model := range spec.models() {
		if !isLocalSpecModel(model.ID) {
			current = append(current, model)
		}
	}
	var catalog struct {
		Data []struct {
			ID             string   `json:"id"`
			Name           string   `json:"name"`
			Provider       string   `json:"provider"`
			ThinkingLevels []string `json:"thinking_levels"`
		} `json:"data"`
	}
	client := api.New(gw.url).WithBearer(gw.key)
	if err := client.Do(ctx, http.MethodGet, "/v1/models?detail=1&provider="+gatewayCatalogProviders, nil, &catalog); err != nil {
		if strings.Contains(err.Error(), "provider_credentials_missing") {
			return errNoProviderCredentials
		}
		return api.HumanError(err)
	}
	models := []agentModel{}
	known := map[string][]string{}
	for _, model := range catalog.Data {
		known[model.ID] = model.ThinkingLevels
		models = append(models, agentModel{ID: model.ID, DisplayName: model.Name, Provider: model.Provider, SupportedLevels: model.ThinkingLevels})
	}
	// Only Dari's canonical models are offered, as on a hosted router. A
	// canonical model newer than the bundled catalog is still served by the
	// gateway, so it is offered with Dari's own name and thinking levels.
	var canonical struct {
		Data []struct {
			ID             string   `json:"id"`
			Name           string   `json:"name"`
			Maker          string   `json:"maker"`
			ThinkingLevels []string `json:"thinking_levels"`
		} `json:"data"`
	}
	if err := client.Do(ctx, http.MethodGet, "/v1/canonical-models", nil, &canonical); err != nil {
		return gatewayRouterError(err)
	}
	makerOf := map[string]string{}
	// Makers are listed in the order the catalog first names them.
	makers := []string{}
	for _, model := range canonical.Data {
		makerOf[model.ID] = model.Maker
		if !slices.Contains(makers, model.Maker) {
			makers = append(makers, model.Maker)
		}
	}
	offered := []agentModel{}
	for _, model := range models {
		if maker, ok := makerOf[model.ID]; ok {
			model.Maker = maker
			offered = append(offered, model)
		}
	}
	for _, model := range canonical.Data {
		if _, ok := known[model.ID]; !ok {
			known[model.ID] = model.ThinkingLevels
			offered = append(offered, agentModel{ID: model.ID, DisplayName: model.Name, Maker: model.Maker, Provider: providerOf(model.ID), SupportedLevels: model.ThinkingLevels})
		}
	}
	models = offered
	defaults := []string{}
	currentLevels := map[string][]string{}
	for _, model := range current {
		defaults = append(defaults, model.ID)
		// A model without thinking levels in the config offers all of them.
		currentLevels[model.ID] = model.Thinking
		if len(model.Thinking) == 0 {
			currentLevels[model.ID] = known[model.ID]
		}
		if !slices.ContainsFunc(models, func(m agentModel) bool { return m.ID == model.ID }) {
			models = append(models, agentModel{ID: model.ID, DisplayName: model.ID, Provider: providerOf(model.ID)})
		}
	}
	// Group by maker, then by name within each group; a raw id sorts by its
	// model name, not its namespace.
	makerRank := func(m agentModel) int {
		if i := slices.Index(makers, agentModelMaker(m)); i >= 0 {
			return i
		}
		return len(makers)
	}
	sortName := func(m agentModel) string {
		if _, name, ok := strings.Cut(m.ID, "/"); ok && m.DisplayName == m.ID {
			return strings.ToLower(name)
		}
		return strings.ToLower(m.DisplayName)
	}
	// Models the gateway already serves come first, in the order they serve.
	servedFirst := func(m agentModel) int {
		if i := slices.Index(defaults, m.ID); i >= 0 {
			return i
		}
		return len(defaults)
	}
	sort.SliceStable(models, func(i, j int) bool {
		if si, sj := servedFirst(models[i]), servedFirst(models[j]); si != sj {
			return si < sj
		}
		if ri, rj := makerRank(models[i]), makerRank(models[j]); ri != rj {
			return ri < rj
		}
		if mi, mj := agentModelMaker(models[i]), agentModelMaker(models[j]); mi != mj {
			return mi < mj
		}
		return sortName(models[i]) < sortName(models[j])
	})
	note := []string{"Models from a provider serve once it has a connected account or API key."}
	choices, err := selectAgentModels(stdin, stderr, "Models", note, false, models, defaults, currentLevels, nil, nil)
	if err != nil {
		return err
	}
	if len(choices) == 0 {
		return errors.New("choose at least one model")
	}
	// Without auto-routing the gateway serves the first available model, so
	// models it already served keep their order and new ones follow.
	sort.SliceStable(choices, func(i, j int) bool {
		return position(defaults, choices[i].ID) < position(defaults, choices[j].ID)
	})
	tier := routerSpecStep{Sources: []string{"plan", "key"}}
	tier.Models = pickedModels(choices, current)
	main := []routerSpecStep{tier}
	local, err := chooseLocalTier(spec, stdin, stderr)
	if err != nil {
		return err
	}
	if local != "" {
		main = append(main, routerSpecStep{Models: []routerSpecModel{{ID: local}}})
	}
	if text, err = withMain(text, main); err != nil {
		return err
	}
	if err := gatewayRouterClient(gw).Do(ctx, http.MethodPut, gatewayRouterPath("default"), map[string]any{"spec_yaml": text}, nil); err != nil {
		return gatewayRouterError(err)
	}
	summary := fmt.Sprintf("Models: %d selected", len(choices))
	if local != "" {
		summary += ", then " + local
	}
	agentStep(stderr, summary)
	return nil
}

// isLocalSpecModel reports whether a router model runs on this computer's
// local engine.
func isLocalSpecModel(id string) bool {
	return strings.HasPrefix(id, "local/")
}

// chooseLocalTier asks which local model, if any, serves once the chosen
// models run out, starting on the one the spec already ends with. "" is none.
// Local inference runs only on a Mac.
func chooseLocalTier(spec routerSpecDoc, stdin io.Reader, stderr io.Writer) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", nil
	}
	models, err := inference.Models()
	if err != nil {
		return "", err
	}
	current := ""
	if n := len(spec.Main); n > 0 && len(spec.Main[n-1].Models) == 1 {
		current = spec.Main[n-1].Models[0].ID
	}
	// The spec's current local model is first, under the cursor.
	ids := []string{""}
	options := []agentChoiceOption{{label: "None", description: "Stop when the models above run out."}}
	for _, model := range models {
		st := localSettingsStatus(model)
		if st.planErr != nil {
			continue
		}
		note := "Ready"
		if !localInstalled(model) {
			note = fmt.Sprintf("Run `dari local pull %s` first · %.1f GB", model.Name, model.DownloadGB)
		}
		option := agentChoiceOption{label: model.Name, note: note, description: windowName(st.plan.setting.ContextWindow) + " · " + strings.Join(model.Input, " + ")}
		if id := "local/" + model.Name; id == current {
			ids, options = slices.Insert(ids, 0, id), slices.Insert(options, 0, option)
		} else {
			ids, options = append(ids, id), append(options, option)
		}
	}
	if len(ids) == 1 {
		return "", nil
	}
	picked, err := runAgentRootChoiceTUI(stdin, stderr, "After These Run Out", []string{"A local model serves when nothing above can."}, options)
	if err != nil {
		return "", err
	}
	return ids[picked], nil
}

// providerOf is the provider prefix of a provider/model id.
func providerOf(id string) string {
	provider, _, _ := strings.Cut(id, "/")
	return provider
}

// position is id's index in ids, or len(ids) when absent.
func position(ids []string, id string) int {
	if i := slices.Index(ids, id); i >= 0 {
		return i
	}
	return len(ids)
}

// reportGatewayModels says what a gateway launch starts on. Without Dari
// Auto Routing it starts on the first model, as a hosted router without the
// Autorouting plan does. On a local gateway it also adds the chosen models no
// connected account or API key serves yet, so the agent can list every chosen
// model, and names them.
func reportGatewayModels(ctx context.Context, gw *gatewayConfig, baseURL, agent string, models agents.Models, stderr io.Writer) agents.Models {
	// A spec router may pin each role to a model, so the start model only
	// describes the gateway's default router.
	if !models.Routing && len(models.Enabled) > 0 && baseURL == gw.url {
		hint := "Switch models with /model"
		if gw.local {
			hint += ", or turn on auto-routing with `dari accounts auto-routing <dari-api-key>`"
		}
		agentPrintln(stderr, fmt.Sprintf("Starting on %s. %s.", startModel(agent, models), hint))
	}
	if !gw.local {
		reportAgentModels(agent, models, false, stderr)
		return models
	}
	_, missing, err := fetchGatewayMissing(ctx, gw, baseURL, agent, models.Enabled)
	if err != nil {
		reportAgentModels(agent, models, false, stderr)
		return models
	}
	for _, need := range missing {
		models.Unavailable = append(models.Unavailable, need.model)
	}
	for _, line := range gatewayMissingLines(missing) {
		agentPrintln(stderr, line)
	}
	reportAgentModels(agent, models, false, stderr)
	return models
}
