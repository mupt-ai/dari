package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

const orderedPrefix = "dari-ordered-"

type orderedFlags struct {
	mode, policy, local string
	order               []string
	fallback, options   bool
}

func (o *orderedFlags) register(cmd *cobra.Command) {
	f := cmd.Flags()
	f.StringVar(&o.mode, "mode", "", "Routing mode: auto (default) or ordered")
	f.StringVar(&o.policy, "policy", "", "Assign a named Ordered policy; with --order, replace its ranking for all users of it")
	f.StringArrayVar(&o.order, "order", nil, "Rank a model and its accounts: provider/model=FIRST,SECOND (repeat in model order)")
	f.BoolVar(&o.options, "ordered-options", false, "List eligible models and subscription accounts as JSON")
	f.BoolVar(&o.fallback, "fallback-local", false, "Use the installed local model after subscriptions are exhausted (implies Ordered)")
	f.StringVar(&o.local, "local-model", "", "Installed local model for --fallback-local")
}

type orderedOption struct {
	ID       string `json:"id"`
	Accounts []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"accounts"`
}

type orderedLocal struct {
	Model  string `json:"model"`
	Window int    `json:"window"`
	Image  bool   `json:"image"`
}
type orderedPolicy struct {
	Accounts map[string][]string `json:"accounts"`
	Local    *orderedLocal       `json:"local,omitempty"`
}
type orderedSpec struct {
	Name    string
	Models  []string
	Ordered orderedPolicy
	// Keep the gateway's other settings (including privacy), model thinking
	// levels and both scalar and expanded model forms through edits and undo.
	raw      map[string]any
	expanded map[string]any
}

func decodeOrdered(raw []byte) (orderedSpec, error) {
	var s orderedSpec
	if err := yaml.Unmarshal(raw, &s.raw); err != nil {
		return s, err
	}
	s.Name, _ = s.raw["name"].(string)
	routing, _ := s.raw["routing"].(map[string]any)
	data, err := json.Marshal(routing["ordered"])
	if err != nil {
		return s, err
	}
	if err := json.Unmarshal(data, &s.Ordered); err != nil {
		return s, err
	}
	models, _ := s.raw["models"].([]any)
	s.expanded = map[string]any{}
	for _, model := range models {
		id, _ := model.(string)
		if entry, ok := model.(map[string]any); ok {
			id, _ = entry["id"].(string)
			s.expanded[id] = entry
		}
		if id == "" || len(s.Ordered.Accounts[id]) == 0 {
			return s, errors.New("missing Ordered model or accounts")
		}
		s.Models = append(s.Models, id)
	}
	if len(s.Models) == 0 {
		return s, errors.New("empty Ordered policy")
	}
	return s, nil
}

func (s orderedSpec) payload() map[string]any {
	spec := map[string]any{}
	maps.Copy(spec, s.raw)
	routing := map[string]any{}
	original, _ := s.raw["routing"].(map[string]any)
	maps.Copy(routing, original)
	routing["ordered"] = s.Ordered
	models := make([]any, len(s.Models))
	for i, id := range s.Models {
		models[i] = id
		if entry, ok := s.expanded[id]; ok {
			models[i] = entry
		}
	}
	spec["name"], spec["models"], spec["routing"] = s.Name, models, routing
	return map[string]any{"spec": spec}
}

func (s *orderedSpec) rank(entries []string, options []orderedOption) error {
	s.Models = nil
	s.Ordered.Accounts = map[string][]string{}
	for _, entry := range entries {
		id, names, _ := strings.Cut(entry, "=")
		idx := slices.IndexFunc(options, func(m orderedOption) bool { return m.ID == id })
		if idx < 0 || slices.Contains(s.Models, id) {
			return fmt.Errorf("unknown, ineligible or duplicate model %q; see --ordered-options", id)
		}
		var accounts []string
		for _, name := range strings.Split(names, ",") {
			found := ""
			for _, a := range options[idx].Accounts {
				if name == a.Name || name == a.ID {
					found = a.ID
					break
				}
			}
			if found == "" || slices.Contains(accounts, found) {
				return fmt.Errorf("unknown, ineligible or duplicate subscription %q for %s", name, id)
			}
			accounts = append(accounts, found)
		}
		s.Models = append(s.Models, id)
		s.Ordered.Accounts[id] = accounts
	}
	if len(entries) == 0 {
		return errors.New("select at least one model with --order provider/model=ACCOUNT,ACCOUNT")
	}
	return nil
}

// Rank by picking the next item from those left. Done excludes unselected
// items: newly connected plans must never extend an existing policy.
func promptRanking(in io.Reader, out io.Writer, title string, remaining []string) ([]string, error) {
	var ranked []string
	for len(remaining) > 0 {
		choices := []agentChoiceOption{}
		for _, label := range remaining {
			choices = append(choices, agentChoiceOption{label: label})
		}
		if len(ranked) > 0 {
			choices = append(choices, agentChoiceOption{label: "Done"})
		}
		lines := []string{"Choose in priority order. Only selected items will be used."}
		if len(ranked) > 0 {
			lines = append(lines, strings.Join(ranked, " → "))
		}
		index, err := runAgentRootChoiceTUI(in, out, title, lines, choices)
		if err != nil {
			return nil, err
		}
		if index == len(remaining) {
			break
		}
		ranked = append(ranked, remaining[index])
		remaining = slices.Delete(remaining, index, index+1)
	}
	return ranked, nil
}

func promptOrder(in io.Reader, out io.Writer, options []orderedOption, fallback *bool) ([]string, error) {
	var models []string
	for _, m := range options {
		models = append(models, m.ID)
	}
	ranked, err := promptRanking(in, out, "Model Order", models)
	if err != nil {
		return nil, err
	}
	var entries []string
	for _, id := range ranked {
		m := options[slices.IndexFunc(options, func(m orderedOption) bool { return m.ID == id })]
		var accounts []string
		for _, a := range m.Accounts {
			accounts = append(accounts, a.Name)
		}
		names, err := promptRanking(in, out, "Account Order · "+id, accounts)
		if err != nil {
			return nil, err
		}
		entries = append(entries, id+"="+strings.Join(names, ","))
	}
	if !*fallback && runtime.GOOS != "windows" {
		pick, err := runAgentRootChoiceTUI(in, out, "After Subscriptions Run Out", nil, []agentChoiceOption{{label: "Stop"}, {label: "Use Local Inference", note: defaultLocalModel()}})
		if err != nil {
			return nil, err
		}
		*fallback = pick == 1
	}
	return entries, nil
}

func assignOrdered(name, id string) error {
	settings, _, err := gateway.Load()
	if err != nil {
		return err
	}
	if settings.OrderedRouters[name] == id {
		return nil
	}
	if id == "" {
		delete(settings.OrderedRouters, name)
	} else {
		settings.OrderedRouters = setKey(settings.OrderedRouters, name, id)
	}
	return gateway.Save(settings)
}

// A local fallback is checked against the actual request by the gateway.
// It must not lower the agent's normal subscription compaction threshold.
func orderedModels() agents.Models {
	return agents.Models{Routing: true, Ordered: true}
}

func readOrdered(client *api.Client, ctx context.Context, id string) (orderedSpec, error) {
	var raw []byte
	var spec orderedSpec
	if err := client.Do(ctx, http.MethodGet, gatewayRouterPath(id), nil, &raw); err != nil {
		return spec, err
	}
	spec, err := decodeOrdered(raw)
	if err != nil {
		return spec, fmt.Errorf("%s is not an Ordered policy: %w", id, err)
	}
	return spec, nil
}

func (o orderedFlags) setup(cmd *cobra.Command, l agentLaunch) error {
	ctx, in, out := cmd.Context(), cmd.InOrStdin(), cmd.ErrOrStderr()
	agent, _ := agentNamed(l.name)
	if o.mode != "" && o.mode != "ordered" {
		return errors.New("choose --mode auto or --mode ordered")
	}
	if o.fallback && runtime.GOOS == "windows" {
		return errors.New("local inference is not available on Windows; use --mode ordered without --fallback-local for subscriptions")
	}
	if o.local != "" && !o.fallback {
		return errors.New("--local-model needs --fallback-local")
	}
	if o.policy == "" {
		settings, _, err := gateway.Load()
		if err != nil {
			return err
		}
		o.policy = strings.TrimPrefix(settings.OrderedRouters[l.name], orderedPrefix)
		if o.policy == "" {
			o.policy = l.name
		}
	}
	if gatewayRouterIDPattern.MatchString(o.policy) {
		return errors.New("use letters, digits, - and _ in a policy name")
	}
	if external, err := selfHostedGateway(); err != nil {
		return err
	} else if external {
		return errors.New("Ordered setup needs this computer's gateway; unset DARI_GATEWAY_URL")
	}
	gw, err := computerGateway(ctx, in, out)
	if err != nil {
		return err
	}
	client := gatewayClient(gw)
	var options struct {
		Models []orderedOption `json:"models"`
	}
	if err = client.Do(ctx, http.MethodGet, "/v1/ordered-options?harness="+agent.CodingAgent, nil, &options); err != nil {
		return gatewayRouterError(err)
	}
	if o.options {
		return json.NewEncoder(cmd.OutOrStdout()).Encode(options)
	}
	if len(options.Models) == 0 {
		return errors.New("no eligible subscriptions; connect one with `dari accounts`")
	}
	if agent.RoutesOnlyWhenSetUp() {
		l.setupCLI = true
	}
	if l.setup() && (agent.Setup == nil || l.setupDesktop && agent.Setup.Desktop == "") {
		return errors.New("this agent does not support that setup target")
	}
	id := orderedPrefix + o.policy
	path := gatewayRouterPath(id)
	spec, err := readOrdered(client, ctx, id)
	creating := api.AsHTTPError(err) != nil && api.AsHTTPError(err).Status == 404
	if err != nil && !creating {
		return gatewayRouterError(err)
	}
	if creating {
		spec.Name = o.policy
	}
	if len(o.order) == 0 && (creating || o.mode == "ordered") && agentInputIsTerminal(in) {
		o.order, err = promptOrder(in, out, options.Models, &o.fallback)
		if err != nil {
			return err
		}
	}
	previous := spec
	if len(o.order) > 0 || creating {
		if err = spec.rank(o.order, options.Models); err != nil {
			return err
		}
		spec.Ordered.Local = nil
	}
	eligible := false
	for _, m := range options.Models {
		for _, a := range m.Accounts {
			if slices.Contains(spec.Ordered.Accounts[m.ID], a.ID) {
				eligible = true
			}
		}
	}
	if !eligible {
		return fmt.Errorf("no accounts in %s can serve %s", o.policy, l.name)
	}
	if o.fallback {
		if o.local == "" && spec.Ordered.Local != nil {
			o.local = spec.Ordered.Local.Model
		}
		if o.local == "" {
			o.local = defaultLocalModel()
		}
		model, err := localModel(o.local)
		if err != nil {
			return err
		}
		st := gatherLocalStatus(ctx, model)
		if st.planErr != nil {
			return st.planErr
		}
		if !st.engine || !st.weights {
			return fmt.Errorf("local model not installed; run `dari local pull %s` first", o.local)
		}
		window := st.plan.setting.ContextWindow
		spec.Ordered.Local = &orderedLocal{model.Name, window, slices.Contains(model.Input, "image")}
	}
	if local := spec.Ordered.Local; local != nil && local.Window < agent.LocalContextWindow {
		return fmt.Errorf("%s needs %d tokens; increase the local context in `dari local`", agent.Label, agent.LocalContextWindow)
	}
	changed := len(o.order) > 0 || o.fallback
	if changed {
		if err = client.Do(ctx, http.MethodPut, path, spec.payload(), nil); err != nil {
			return gatewayRouterError(err)
		}
	}
	cli, desktop := agentSetUp(ctx, l.name)
	if cli || desktop || l.setup() {
		if err = writeAgentSetup(ctx, l.name, cli || l.setupCLI, desktop || l.setupDesktop, gw.key, gw.url+"/"+id, orderedModels()); err != nil {
			// Setup can be refused by the native agent (e.g. a plugin
			// policy). Don't change other agents sharing the same router.
			if changed {
				var rollback error
				if creating {
					rollback = client.Do(ctx, http.MethodDelete, path, nil, nil)
				} else {
					rollback = client.Do(ctx, http.MethodPut, path, previous.payload(), nil)
				}
				if rollback != nil {
					return errors.Join(err, fmt.Errorf("restore policy %s: %w", o.policy, rollback))
				}
			}
			return err
		}
		syncLoginItem(ctx, out)
	}
	if err = assignOrdered(l.name, id); err != nil {
		return err
	}
	fmt.Fprintf(out, "%s uses Ordered policy %s: %s. Undo with `dari setup %s --mode auto`.\n", agent.Label, o.policy, strings.Join(spec.Models, " → "), l.name)
	return nil
}

// A gateway-held session runs offline and never registers the fallback on
// unrelated routers. EOF on stdin releases the shared engine lock.
func fallbackSession(cmd *cobra.Command, args []string) error {
	window, err := strconv.Atoi(args[1])
	if err != nil || window < 1 || !isLocalModel(args[0]) {
		return errors.New("invalid fallback model or context")
	}
	s, _, err := startLocalSession(cmd.Context(), agentLaunch{localModel: args[0], localWindow: window}, cmd.ErrOrStderr())
	if err != nil {
		return err
	}
	defer s.close()
	if s.window < window {
		return errors.New("running engine has too small a context window")
	}
	fmt.Fprintln(cmd.OutOrStdout(), s.base+"/v1")
	_, err = io.Copy(io.Discard, cmd.InOrStdin())
	return err
}
