package cli

import (
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/auth"
)

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, gf *globalFlags) {
		cmd := &cobra.Command{
			Use:     "router",
			Aliases: []string{"routers"},
			Short:   "Manage routers: your hosted org's, or on a gateway, a router spec file each",
		}
		cmd.PersistentFlags().Bool("hosted", false, "Act on your hosted Dari org even while DARI_GATEWAY_URL routes agents through a gateway")
		cmd.AddCommand(
			newRouterListCmd(gf),
			newRouterGetCmd(gf),
			newRouterModelsCmd(gf),
			newRouterModelCmd(gf),
			newRouterCompareCmd(gf),
			newRouterRequestCostsCmd(),
			newRouterApplyCmd(gf),
			newRouterAssignAgentCmd(gf),
			newRouterExperimentsCmd(gf),
			newRouterPublishCmd(gf),
			newRouterUnpublishCmd(gf),
			newRouterDeleteCmd(gf),
			newRouterPullCmd(gf),
		)
		root.AddCommand(cmd)
	})
}

func newRouterListCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List routers for the current org, or on the gateway",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if gw, err := routerGateway(cmd); err != nil || gw != nil {
				if err != nil {
					return err
				}
				return listGatewayRouters(cmd, gw)
			}
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodGet, "/v1/organizations/current/routers", nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
}

func newRouterGetCmd(gf *globalFlags) *cobra.Command {
	var asYAML bool
	cmd := &cobra.Command{
		Use:   "get <router_id_or_endpoint>",
		Short: "Show one router for the current org; --yaml prints it as a router spec",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if gw, err := routerGateway(cmd); err != nil || gw != nil {
				if err != nil {
					return err
				}
				return getGatewayRouter(cmd, gw, args[0])
			}
			routerID, err := normalizeRouterID(args[0])
			if err != nil {
				return err
			}
			if asYAML {
				return getRouterSpec(cmd, gf, routerID)
			}
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodGet, "/v1/organizations/current/routers/"+url.PathEscape(routerID), nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
	cmd.Flags().BoolVar(&asYAML, "yaml", false, "Print the router as a spec `dari router apply` takes: everything but credentials")
	return cmd
}

func newRouterModelsCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "models",
		Short: "List models available for router selection, grouped by provider",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodGet, "/v1/organizations/current/routers/model-catalog", nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
}

func newRouterModelCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "model <model-id>",
		Short: "Show a model's eval scores at each thinking level, and which are measured or imputed",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return printModelEvals(cmd, gf, "", url.Values{"model": {args[0]}})
		},
	}
}

func newRouterCompareCmd(gf *globalFlags) *cobra.Command {
	var thinkingA, thinkingB string
	cmd := &cobra.Command{
		Use:   "compare <model-id> <model-id>",
		Short: "Compare two models' scores on every eval, each at one thinking level",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			query := url.Values{"a": {args[0]}, "b": {args[1]}}
			if thinkingA != "" {
				query.Set("thinking_a", thinkingA)
			}
			if thinkingB != "" {
				query.Set("thinking_b", thinkingB)
			}
			return printModelEvals(cmd, gf, "/compare", query)
		},
	}
	cmd.Flags().StringVar(&thinkingA, "thinking-a", "", "Thinking level for the first model (default: the model's default level)")
	cmd.Flags().StringVar(&thinkingB, "thinking-b", "", "Thinking level for the second model (default: the model's default level)")
	return cmd
}

// printModelEvals prints the routing service's model evals, which imputes
// scores the way a router does.
func printModelEvals(cmd *cobra.Command, gf *globalFlags, suffix string, query url.Values) error {
	apiURL, err := gf.resolveAPIURL()
	if err != nil {
		return err
	}
	client, err := auth.OrgKeyClient(apiURL)
	if err != nil {
		return err
	}
	client.BaseURL = activityBaseURL(apiURL)
	path := "/v1/organizations/current/routing/model-evals" + suffix + "?" + query.Encode()
	var resp map[string]any
	if err := client.Do(cmd.Context(), http.MethodGet, path, nil, &resp); err != nil {
		return err
	}
	return printJSON(resp)
}

func newRouterAssignAgentCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "assign-agent <router_id_or_endpoint> <agent>",
		Short: "Make a coding agent launched by dari use this router",
		Long: "Make a coding agent launched by dari use this router. Agents are " +
			strings.Join(codingAgentNames(), ", ") +
			". Assign an agent to the default router to undo; `dari router list` shows each router's coding_agents.",
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			routerID, err := normalizeRouterID(args[0])
			if err != nil {
				return err
			}
			setup, ok := agentSetups[args[1]]
			if !ok {
				return fmt.Errorf("unknown coding agent %q; use one of %s", args[1], strings.Join(codingAgentNames(), ", "))
			}
			path := "/v1/organizations/current/routers/" + url.PathEscape(routerID) + "/coding-agents/" + url.PathEscape(setup.CodingAgent)
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodPut, path, nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
}

// codingAgentNames are the launcher names of the agents dari sets up.
func codingAgentNames() []string {
	names := make([]string, 0, len(agentSetups))
	for name := range agentSetups {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func newRouterDeleteCmd(gf *globalFlags) *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "delete <router_id_or_endpoint>",
		Short: "Soft-delete a router for the current org",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if gw, err := routerGateway(cmd); err != nil || gw != nil {
				if err != nil {
					return err
				}
				return deleteGatewayRouter(cmd, gw, args[0])
			}
			routerID, err := normalizeRouterID(args[0])
			if err != nil {
				return err
			}
			if !yes && !confirm(fmt.Sprintf("Delete router %s? API keys pointing at it will stop routing. [y/N] ", routerID)) {
				return fmt.Errorf("aborted")
			}
			var resp map[string]any
			if err := orgKeyRequest(cmd, gf, http.MethodDelete, "/v1/organizations/current/routers/"+url.PathEscape(routerID), nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
	cmd.Flags().BoolVar(&yes, "yes", false, "Skip the interactive confirmation prompt")
	return cmd
}

func looksLikeRouterManifestPath(arg string) bool {
	trimmed := strings.TrimSpace(arg)
	ext := strings.ToLower(filepath.Ext(trimmed))
	return trimmed == "." ||
		trimmed == ".." ||
		ext == ".yml" ||
		ext == ".yaml" ||
		strings.Contains(trimmed, "/") ||
		strings.Contains(trimmed, string(filepath.Separator))
}

func resolveRouterManifestPath(rawPath string) (string, error) {
	path := strings.TrimSpace(rawPath)
	if path == "" {
		return "", fmt.Errorf("router manifest path is required")
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", fmt.Errorf("router manifest %s: %w", path, err)
	}
	if !info.IsDir() {
		return path, nil
	}
	for _, name := range []string{"router.yml", "router.yaml"} {
		candidate := filepath.Join(path, name)
		if candidateInfo, err := os.Stat(candidate); err == nil && !candidateInfo.IsDir() {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("router manifest directory %s must contain router.yml or router.yaml", path)
}
