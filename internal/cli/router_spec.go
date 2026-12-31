package cli

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// A router spec is everything a router is, in one YAML file, with no
// credentials: `dari router get <id> --yaml` prints one, and `dari router
// apply <file>` creates or updates a router from one. The API parses and
// validates it, so every client reads specs the same way.

func newRouterApplyCmd(gf *globalFlags) *cobra.Command {
	var routerID string
	cmd := &cobra.Command{
		Use:   "apply <router.yaml>",
		Short: "Create or update a router from a router spec file",
		Long: "Create or update a router from a router spec file. On a gateway it saves the file there, under " +
			"--router or the file's name. Hosted, it updates the router named by --router, " +
			"else your org's router with the spec's name, else creates one, replacing its whole spec.\n\n" +
			"A spec lists tiers under `main:` (and optionally `subagents:`), top to bottom; each request is served " +
			"by the first tier with a model something can pay for now, from the sources the tier names " +
			"(plan, reset, key, managed; default plan). A `- reset: [claude]` step spends a banked reset when " +
			"nothing above it is live. `dari router get <id> --yaml` prints a router as a spec. " +
			"See https://docs.dari.dev/routers/router-spec.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			spec, err := loadRouterSpec(args[0])
			if err != nil {
				return err
			}
			if gw, err := routerGateway(cmd); err != nil || gw != nil {
				if err != nil {
					return err
				}
				return putGatewayRouter(cmd, gw, cmp.Or(routerID, gatewayRouterIDForFile(args[0])), spec)
			}
			body := map[string]any{"spec_yaml": spec}
			if routerID != "" {
				id, err := normalizeRouterID(routerID)
				if err != nil {
					return err
				}
				body["router_id"] = id
			}
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodPost, "/v1/organizations/current/routers/apply", body, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
	cmd.Flags().StringVar(&routerID, "router", "", "Router to update (default: your router with the spec's name)")
	return cmd
}

// loadRouterSpec reads a spec file, or a directory holding router.yaml, as
// the text the API parses.
func loadRouterSpec(rawPath string) (string, error) {
	path, err := resolveRouterManifestPath(rawPath)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read router spec %s: %w", path, err)
	}
	return string(data), nil
}

func getRouterSpec(cmd *cobra.Command, gf *globalFlags, routerID string) error {
	var document []byte
	path := "/v1/organizations/current/routers/" + url.PathEscape(routerID) + "/spec?format=yaml"
	if err := orgKeyRequest(cmd, gf, http.MethodGet, path, nil, &document); err != nil {
		return err
	}
	_, err := cmd.OutOrStdout().Write(document)
	return err
}

// routerSpecModel is one model of a router spec tier: written as its bare ID,
// or as a map when it names thinking levels or a provider.
type routerSpecModel struct {
	ID               string   `yaml:"id"`
	Thinking         []string `yaml:"thinking,omitempty"`
	Provider         string   `yaml:"provider,omitempty"`
	AllowLongContext bool     `yaml:"allow_long_context,omitempty"`
	Fast             bool     `yaml:"fast,omitempty"`
	Sources          []string `yaml:"sources,omitempty"`
}

func (m *routerSpecModel) UnmarshalYAML(node *yaml.Node) error {
	if node.Kind == yaml.ScalarNode {
		return node.Decode(&m.ID)
	}
	type plain routerSpecModel
	return node.Decode((*plain)(m))
}

func (m routerSpecModel) MarshalYAML() (any, error) {
	if len(m.Thinking) == 0 && m.Provider == "" && !m.Fast && !m.AllowLongContext && len(m.Sources) == 0 {
		return m.ID, nil
	}
	type plain routerSpecModel
	return plain(m), nil
}

// routerSpecStep is a tier (models, with optional sources) or a reset step.
// The CLI reads only what it shows; the gateway parses and checks the rest.
type routerSpecStep struct {
	Models  []routerSpecModel `yaml:"models,omitempty"`
	Sources []string          `yaml:"sources,omitempty"`
	Reset   []string          `yaml:"reset,omitempty"`
	Route   string            `yaml:"route,omitempty"`
	Prompt  string            `yaml:"prompt,omitempty"`
}

// routerSpecDoc is what the CLI reads of a router spec: its name and steps.
type routerSpecDoc struct {
	Name      string           `yaml:"name"`
	Main      []routerSpecStep `yaml:"main"`
	Subagents []routerSpecStep `yaml:"subagents,omitempty"`
}

// models are every model in any tier, first-seen order.
func (d routerSpecDoc) models() []routerSpecModel {
	var models []routerSpecModel
	for _, step := range append(slices.Clone(d.Subagents), d.Main...) {
		for _, model := range step.Models {
			if !slices.ContainsFunc(models, func(m routerSpecModel) bool { return m.ID == model.ID }) {
				models = append(models, model)
			}
		}
	}
	return models
}

// withMain is spec's YAML text with its main steps replaced by main, keeping
// every other field as written.
func withMain(spec string, main []routerSpecStep) (string, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(spec), &doc); err != nil {
		return "", err
	}
	if len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return "", errors.New("router spec must be a map")
	}
	var steps yaml.Node
	if err := steps.Encode(main); err != nil {
		return "", err
	}
	root := doc.Content[0]
	found := false
	for i := 0; i+1 < len(root.Content); i += 2 {
		if root.Content[i].Value == "main" {
			root.Content[i+1], found = &steps, true
		}
	}
	if !found {
		root.Content = append(root.Content, &yaml.Node{Kind: yaml.ScalarNode, Value: "main"}, &steps)
	}
	return specYAML(&doc)
}

// specYAML writes a spec in block style, indented as the docs show it.
func specYAML(spec any) (string, error) {
	var out strings.Builder
	encoder := yaml.NewEncoder(&out)
	encoder.SetIndent(2)
	if err := encoder.Encode(spec); err != nil {
		return "", err
	}
	return out.String(), encoder.Close()
}

// isOneTier reports whether the spec is what the models picker writes: a
// single tier of models, and nothing else steering the walk.
func (d routerSpecDoc) isOneTier() bool {
	return len(d.Subagents) == 0 && len(d.Main) == 1 && len(d.Main[0].Reset) == 0 && d.Main[0].Route == "" && d.Main[0].Prompt == ""
}

// specWithMain is spec, a spec document as JSON reads it, with its main steps
// replaced by main.
func specWithMain(spec map[string]any, main []routerSpecStep) (map[string]any, error) {
	steps, err := specValue(main)
	if err != nil {
		return nil, err
	}
	out := maps.Clone(spec)
	if out == nil {
		out = map[string]any{}
	}
	out["main"] = steps
	return out, nil
}

// specValue is v as plain values, ready to send as JSON.
func specValue(v any) (any, error) {
	text, err := specYAML(v)
	if err != nil {
		return nil, err
	}
	var out any
	return out, yaml.Unmarshal([]byte(text), &out)
}

// provider is who serves the model: the one its spec names, else its ID's
// prefix.
func (m routerSpecModel) provider() string {
	return cmp.Or(m.Provider, providerOf(m.ID))
}

// paidOnlyByPlans reports whether every model on the router is paid for only
// by the user's plans: its sources, the model's own, else its tier's, else
// plan, never a key or Dari credits. A local model is paid by nothing.
func (d routerSpecDoc) paidOnlyByPlans() bool {
	models := 0
	for _, step := range append(slices.Clone(d.Subagents), d.Main...) {
		for _, model := range step.Models {
			models++
			sources := model.Sources
			if len(sources) == 0 {
				sources = step.Sources
			}
			if len(sources) == 0 {
				sources = []string{"plan"}
			}
			if isLocalSpecModel(model.ID) || slices.ContainsFunc(sources, func(source string) bool { return source != "plan" && source != "reset" }) {
				return false
			}
		}
	}
	return models > 0
}

// pickedModels are the models the picker chose, with the thinking levels it
// chose, each keeping the provider, speed preference and sources it had in
// current.
func pickedModels(choices []agentModelChoice, current []routerSpecModel) []routerSpecModel {
	models := make([]routerSpecModel, 0, len(choices))
	for _, choice := range choices {
		model := routerSpecModel{ID: choice.ID}
		if i := slices.IndexFunc(current, func(m routerSpecModel) bool { return m.ID == choice.ID }); i >= 0 {
			model = current[i]
		}
		model.Thinking = choice.Levels
		models = append(models, model)
	}
	return models
}
