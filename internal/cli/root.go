// Package cli wires up the cobra command tree for the `dari` binary.
package cli

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/auth"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/state"
)

// Execute runs the root command. version is injected at build time via
// -ldflags -X main.version=...; an empty string is displayed as "dev".
func Execute(version string) int {
	if version != "" {
		cliVersion = version
	}
	if launch, ok := parseAgentLaunch(os.Args[1:]); ok {
		gateway.ScheduleUpdate(version)
		ctx := context.Background()
		if launch.localModel != "" && !agents.OnlyRequestsInfo(launch.args) {
			if err := prepareLocal(ctx, &launch, os.Stdin, os.Stderr); err != nil {
				if errors.Is(err, errAgentChoiceCanceled) || errors.Is(err, errAgentQuit) {
					return 0
				}
				fmt.Fprintln(os.Stderr, err)
				return 1
			}
		}
		if agent, _ := agentNamed(launch.name); launch.localModel != "" || agent.HandlesInterrupt {
			// Ctrl-C belongs to the agent (interrupt turn / exit), not the
			// wrapper. Keep cleanup alive until its TUI exits. A launch that
			// hands its process over to the agent drops these handlers there.
			interrupts := make(chan os.Signal, 1)
			signal.Notify(interrupts, os.Interrupt)
			defer signal.Stop(interrupts)
			var cancel context.CancelFunc
			ctx, cancel = signal.NotifyContext(ctx, agents.ShutdownSignals()...)
			defer cancel()
		}
		return runAgentLaunch(
			ctx,
			launch,
			os.Stdin,
			os.Stdout,
			os.Stderr,
		)
	}

	root := newRootCmd(version)
	if err := root.Execute(); err != nil {
		// Cobra already prints the error — just return a non-zero exit.
		return 1
	}
	return 0
}

// cliVersion is this build's version, for release downloads.
var cliVersion = "dev"

// globalFlags hold cross-command options resolved at root level.
//
//go:embed skill/SKILL.md
var skillFile embed.FS

type globalFlags struct {
	apiURL  string
	version string
	skill   bool
}

func newRootCmd(version string) *cobra.Command {
	if version == "" {
		version = "dev"
	}
	gf := &globalFlags{version: version}
	cmd := &cobra.Command{
		Use:   "dari",
		Short: "Route coding agents through Dari and manage your routers.",
		Long: "Launch a coding agent with Dari, or use Dari commands to manage routing.\n\n" +
			"Agent launchers pass their arguments through to the agent. Hosted Dari Commands\n" +
			"manage your hosted Dari org, whichever way your agents route. Local Inference\n" +
			"runs a model on this Mac (24 GB or more): `dari <agent> --local` sets it up the first time,\n" +
			"and `dari local` chooses which.",
		SilenceUsage:  true,
		SilenceErrors: false,
		Version:       version,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if !gf.skill {
				return cmd.Help()
			}
			content, err := skillFile.ReadFile("skill/SKILL.md")
			if err != nil {
				return fmt.Errorf("read embedded skill: %w", err)
			}
			_, err = cmd.OutOrStdout().Write(content)
			return err
		},
	}
	cmd.SetVersionTemplate("dari {{.Version}}\n")

	cmd.PersistentFlags().StringVar(&gf.apiURL, "api-url", "", "Override the Dari API base URL (defaults to $DARI_API_URL or the cached value)")
	_ = cmd.PersistentFlags().MarkHidden("api-url")
	cmd.PersistentFlags().BoolVar(&gf.skill, "skill", false, "Print the Dari agent skill and exit")
	cmd.PersistentPreRun = func(cmd *cobra.Command, _ []string) {
		if gf.skill {
			return
		}
		maybePrintUpdateNotice(cmd, version)
		printHostedNote(cmd)
	}

	// Subcommands are registered by their respective files via init().
	registerCommands(cmd, gf)
	return cmd
}

// commandRegistrars is the set of functions that append subcommands to the
// root. Each command file appends to this slice from its init().
var commandRegistrars []func(*cobra.Command, *globalFlags)

// hostedGroup lists commands that manage the hosted Dari org, whichever way
// coding agents route.
const hostedGroup = "hosted"

// localInferenceGroup lists the commands that run models on this computer.
const localInferenceGroup = "local-inference"

func registerCommands(root *cobra.Command, gf *globalFlags) {
	for _, fn := range commandRegistrars {
		fn(root, gf)
	}
	root.AddGroup(
		&cobra.Group{ID: "agents", Title: "Agent Launchers"},
		&cobra.Group{ID: "dari", Title: "Dari Commands"},
		&cobra.Group{ID: hostedGroup, Title: "Hosted Dari Commands"},
		&cobra.Group{ID: localInferenceGroup, Title: "Local Inference"},
	)
	for _, command := range root.Commands() {
		if _, ok := agentNamed(command.Name()); ok {
			command.GroupID = "agents"
			continue
		}
		if command.GroupID == "" {
			command.GroupID = "dari"
		}
	}
}

// printHostedNote says, when agents route through a gateway, that a hosted
// command acts on the hosted org, which the gateway does not use.
func printHostedNote(cmd *cobra.Command) {
	top := cmd
	for top.HasParent() && top.Parent().HasParent() {
		top = top.Parent()
	}
	if top.GroupID != hostedGroup || top.Name() == "auth" {
		return
	}
	if gw, err := standaloneGateway(); gw == nil || err != nil {
		return
	}
	fmt.Fprintf(cmd.ErrOrStderr(), "Hosted Dari (%s): your gateway doesn't use this; it authenticates with DARI_GATEWAY_KEYS.\n", hostedAccount())
}

// hostedAccount names who hosted commands act as: the current org, or the
// DARI_API_KEY in the environment.
func hostedAccount() string {
	if auth.EnvAPIKeyValue() != "" {
		return "DARI_API_KEY"
	}
	if s, err := state.Load(); err == nil {
		if org := s.CurrentOrg(); org != nil {
			return org.Name
		}
	}
	return "not signed in"
}

// resolveAPIURL implements flag → env → state → default precedence.
// DARI_API_KEY mode skips cached browser-login state.
func (gf *globalFlags) resolveAPIURL() (string, error) {
	if v := strings.TrimSpace(gf.apiURL); v != "" {
		return api.NormalizeURL(v), nil
	}
	if v := strings.TrimSpace(os.Getenv("DARI_API_URL")); v != "" {
		return api.NormalizeURL(v), nil
	}
	if auth.EnvAPIKeyValue() != "" {
		return api.DefaultAPIURL, nil
	}
	s, err := state.Load()
	if err != nil {
		return "", err
	}
	if s.APIURL != "" {
		return api.NormalizeURL(s.APIURL), nil
	}
	return api.DefaultAPIURL, nil
}

// printJSON writes a pretty-printed JSON document to stdout, matching the
// Python CLI's `json.dumps(..., indent=2, sort_keys=True)` layout closely
// enough that consumers parsing stdout don't break. Go's encoder already
// sorts map keys alphabetically, so only indent setup is needed.
func printJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return fmt.Errorf("encode json: %w", err)
	}
	return nil
}

// orgKeyRequest issues a request authenticated with the current org API key.
// If DARI_API_KEY is set, that key is used instead of cached CLI state.
func orgKeyRequest(cmd *cobra.Command, gf *globalFlags, method, path string, body, out any) error {
	apiURL, err := gf.resolveAPIURL()
	if err != nil {
		return err
	}
	client, err := auth.OrgKeyClient(apiURL)
	if err != nil {
		return err
	}
	return client.Do(cmd.Context(), method, path, body, out)
}
