package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
)

// agentExperiment is a router template an org published: `dari <agent>
// --router <name>`, for any coding agent, launches on a copy of it in the
// current org.
type agentExperiment struct {
	Flag        string `json:"flag"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// What the admin lets run after the user's subscriptions.
	AllowBYOK    bool `json:"allow_byok"`
	AllowManaged bool `json:"allow_managed"`
	// makeDefault is a launch's --default.
	makeDefault bool
}

func listAgentExperiments(ctx context.Context, client *api.Client) ([]agentExperiment, error) {
	var listed struct {
		ExperimentalRouters []agentExperiment `json:"experimental_routers"`
	}
	if err := client.Do(ctx, http.MethodGet, "/v1/organizations/current/experimental-routers", nil, &listed); err != nil {
		return nil, api.HumanError(err)
	}
	return listed.ExperimentalRouters, nil
}

// agentRouterChoice is a launch's `--router <name>`: a template's name, a
// router spec file, or a router ID, with `--default` to make it the agent's.
type agentRouterChoice struct {
	name        string
	makeDefault bool
}

func (choice agentRouterChoice) file() bool {
	return choice.name != "" && looksLikeRouterManifestPath(choice.name)
}

func (choice agentRouterChoice) routerID() bool {
	return strings.HasPrefix(choice.name, "rtr_")
}

// takeAgentRouterChoice takes `--router <name>` and `--default` out of the
// agent's arguments.
func takeAgentRouterChoice(launch *agentLaunch) (agentRouterChoice, error) {
	choice := agentRouterChoice{}
	if _, ok := agentSetups[launch.name]; !ok {
		return choice, nil
	}
	end := slices.Index(launch.args, "--")
	if end < 0 {
		end = len(launch.args)
	}
	found := false
	var kept []string
	for i := 0; i < end; i++ {
		arg := launch.args[i]
		flagName, value, inline := strings.Cut(arg, "=")
		if flagName != "--router" {
			if arg == "--default" {
				choice.makeDefault = true
			} else {
				kept = append(kept, arg)
			}
			continue
		}
		if !inline && i+1 < end {
			i++
			value, inline = launch.args[i], true
		}
		if !inline {
			return choice, fmt.Errorf("%s needs a value; list templates with `dari router experiments`", flagName)
		}
		choice.name, found = value, true
	}
	if !found && choice.makeDefault {
		return choice, errors.New("--default goes with --router <name>")
	}
	if found {
		launch.args = append(kept, launch.args[end:]...)
	}
	return choice, nil
}

// takeAgentExperiment takes the launch's router choice and, when it names a
// template, returns that template with the choice's answers.
func takeAgentExperiment(ctx context.Context, client *api.Client, launch *agentLaunch, stderr io.Writer) (*agentExperiment, error) {
	choice, err := takeAgentRouterChoice(launch)
	if err != nil || choice.name == "" {
		return nil, err
	}
	return lookupAgentExperiment(ctx, client, choice)
}

func lookupAgentExperiment(ctx context.Context, client *api.Client, choice agentRouterChoice) (*agentExperiment, error) {
	experiments, err := listAgentExperiments(ctx, client)
	if err != nil {
		return nil, fmt.Errorf("look up template %q: %w", choice.name, err)
	}
	for _, experiment := range experiments {
		if experiment.Flag == choice.name {
			experiment.makeDefault = choice.makeDefault
			return &experiment, nil
		}
	}
	return nil, fmt.Errorf("no template %q; list them with `dari router experiments`", choice.name)
}

// applyAgentExperiment puts the template's router in the current org, brought
// up to date with what the publisher sets now. With --default, or when the
// user says so in a terminal, the agent uses it from now on.
func applyAgentExperiment(
	ctx context.Context,
	client *api.Client,
	agent string,
	experiment agentExperiment,
	stdin io.Reader,
	stderr io.Writer,
) (string, error) {
	setup := agentSetups[agent]
	var router agentRouter
	path := "/v1/organizations/current/experimental-routers/" + url.PathEscape(experiment.Flag) + "/apply"
	if err := postRouterSetup(ctx, client, agent, path, nil, &router, stdin, stderr); err != nil {
		return "", err
	}
	assigned := slices.Contains(router.CodingAgents, setup.CodingAgent)
	if experiment.makeDefault && !assigned {
		if err := assignAgentRouter(ctx, client, router.ID, setup.CodingAgent); err != nil {
			return "", err
		}
		agentStep(stderr, experiment.Name+" is now your default for "+setup.Label)
		return router.ID, nil
	}
	if assigned || !agentInputIsTerminal(stdin) {
		agentStep(stderr, "Using template "+experiment.Name)
		return router.ID, nil
	}
	var details []string
	if experiment.Description != "" {
		details = []string{experiment.Description}
	}
	choice, err := runAgentChoiceTUI(stdin, stderr, fmt.Sprintf("Make %s Your Default Setup for %s?", experiment.Name, setup.Label), details, []agentChoiceOption{
		{label: "Just This Launch", done: "Using template " + experiment.Name + " for this launch"},
		{label: "Make It My Default", description: fmt.Sprintf("Plain `dari %s` uses it too.", agent), done: experiment.Name + " is now your default for " + setup.Label},
	})
	if err != nil {
		return "", err
	}
	if choice == 1 {
		if err := assignAgentRouter(ctx, client, router.ID, setup.CodingAgent); err != nil {
			return "", err
		}
	}
	return router.ID, nil
}

func newRouterExperimentsCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "experiments",
		Short: "List router templates; launch one with `dari <agent> --router <name>`",
		Long: "List router templates; launch one with `dari <agent> --router <name>`. In a terminal the launch " +
			"offers to make the template the agent's default; `--default` does it without asking.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodGet, "/v1/organizations/current/experimental-routers", nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
}

func newRouterPublishCmd(gf *globalFlags) *cobra.Command {
	var flag, name, description string
	var byok, managed bool
	cmd := &cobra.Command{
		Use:   "publish <router_id_or_endpoint>",
		Short: "Publish a router as a template anyone can launch with `dari <agent> --router <name>`",
		Long: "Publish one of your routers as a template anyone can launch with `dari <agent> --router <name>`. " +
			"Any coding agent can launch it. The name defaults to the router's, such as " +
			"deepseek-subagent. Each launch copies the router's current " +
			"configuration into the user's org; they pay as the spec's sources say, and --byok=false " +
			"or --managed=false takes keys or Dari credits away. " +
			"Publishing again replaces what the template launches.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			routerID, err := normalizeRouterID(args[0])
			if err != nil {
				return err
			}
			body := map[string]any{
				"source_router_id": routerID,
				"allow_byok":       byok,
				"allow_managed":    managed,
			}
			if flag != "" {
				body["flag"] = strings.TrimPrefix(flag, "--")
			}
			if name != "" {
				body["name"] = name
			}
			if description != "" {
				body["description"] = description
			}
			var published agentExperiment
			if err := orgKeyRequest(cmd, gf, http.MethodPost, "/v1/organizations/current/experimental-routers", body, &published); err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Published. Anyone can run: dari <agent> --router %s\n", published.Flag)
			return nil
		},
	}
	cmd.Flags().StringVar(&flag, "template", "", "Template name, such as deepseek-subagent (default: from the router's name)")
	cmd.Flags().StringVar(&name, "name", "", "Name users see (default: the router's name)")
	cmd.Flags().StringVar(&description, "description", "", "One line on what the router does")
	cmd.Flags().BoolVar(&byok, "byok", true, "Let users pay with their own provider keys after subscriptions")
	cmd.Flags().BoolVar(&managed, "managed", true, "Let users pay with Dari credits after their own keys")
	return cmd
}

func newRouterUnpublishCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "unpublish <template>",
		Short: "Stop publishing one of your templates; routers set up from it keep working",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			flag := strings.TrimPrefix(args[0], "--")
			if err := orgKeyRequest(cmd, gf, http.MethodDelete, "/v1/organizations/current/experimental-routers/"+url.PathEscape(flag), nil, nil); err != nil {
				return err
			}
			fmt.Fprintf(cmd.ErrOrStderr(), "Unpublished template %s\n", flag)
			return nil
		},
	}
}
