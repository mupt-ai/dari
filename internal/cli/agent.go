package cli

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/auth"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/state"
)

// routingBaseURL is hosted Dari's routing service; DARI_ROUTING_URL points
// the CLI at another deployment's, as DARI_API_URL does for the API.
var routingBaseURL = strings.TrimRight(cmp.Or(strings.TrimSpace(os.Getenv("DARI_ROUTING_URL")), "https://routing.dari.dev"), "/")

// Each agent has a subcommand. Execute dispatches them before Cobra parses
// anything, so every following argument reaches the agent untouched. Cobra
// only sees them when a Dari flag comes first, which would be dropped, so
// those commands refuse to run.
func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, _ *globalFlags) {
		for _, agent := range agentList {
			name := agent.Name
			root.AddCommand(&cobra.Command{
				Use:                name + " [--local|--private] [args...]",
				Short:              agent.Help,
				DisableFlagParsing: true,
				RunE: func(*cobra.Command, []string) error {
					return fmt.Errorf("%q must be the first argument so Dari can forward all agent arguments", name)
				},
			})
		}
	})
}

type agentLaunch struct {
	auto       bool
	localModel string
	// localWindow and localWeights are the user's choice in the local setup
	// page; zero values take the suggestion for this Mac.
	localWindow  int
	localWeights string
	name         string
	args         []string
	setupCLI     bool
	setupDesktop bool
	removeSetup  bool
	// reconfigure opens the models picker on a router set up earlier, as
	// `dari setup <agent>` does.
	reconfigure bool
	// private runs the launch on localModel alone until the user lets its
	// agent leave private mode (private_session.go).
	private bool
}

// startPick is the model a launch starts on in place of its router's first: the
// --local model, else the user's last pick in the agent.
func (l agentLaunch) startPick() string {
	if l.localModel != "" {
		return agents.ExplicitModelPrefix + "local/" + l.localModel
	}
	return savedAgentModel(l.name)
}

func (l agentLaunch) setup() bool { return l.setupCLI || l.setupDesktop }

// setupCommand is the `dari setup` command that sets the launch's agent up.
func (l agentLaunch) setupCommand() string {
	command := "dari setup " + l.name
	if l.setupCLI {
		command += " --cli"
	}
	if l.setupDesktop {
		command += " --desktop"
	}
	if l.removeSetup {
		command += " --remove"
	}
	return command
}

func parseAgentLaunch(args []string) (agentLaunch, bool) {
	if len(args) == 0 {
		return agentLaunch{}, false
	}

	if _, ok := agentNamed(args[0]); !ok {
		return agentLaunch{}, false
	}
	launch := agentLaunch{name: args[0], args: args[1:]}
	// --private takes the place --local does, and names the model as it does.
	if len(launch.args) > 0 && launch.args[0] == "--private" {
		launch.private, launch.args = true, append([]string{"--local"}, launch.args[1:]...)
	}
	// --local, straight after the agent, runs it on the local model; naming
	// the model is optional. Anywhere else it is the agent's own argument.
	if len(launch.args) > 0 && launch.args[0] == "--local" {
		launch.localModel, launch.args = defaultLocalModel(), launch.args[1:]
		if len(launch.args) > 0 && isLocalModel(launch.args[0]) {
			launch.localModel, launch.args = launch.args[0], launch.args[1:]
		}
	}
	return launch, true
}

func runAgentLaunch(ctx context.Context, launch agentLaunch, stdin io.Reader, stdout, stderr io.Writer) int {
	agent, ok := agentNamed(launch.name)
	if !ok {
		fmt.Fprintf(stderr, "unsupported coding agent %q\n", launch.name)
		return 1
	}
	agentSubtitle = "Setting up " + agent.Label
	path, err := agents.Executable(launch.name)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 127
	}

	// An agent that routes only on its own config runs on the local model
	// alone; the others get it beside their router's models. With --private
	// it stays there: only a launch's own routing can leave.
	if launch.localModel != "" && agent.RoutesOnlyWhenSetUp() {
		if launch.private {
			agentStep(stderr, "Private: "+agent.Label+" runs on local "+launch.localModel+" alone, and cannot leave private mode in this session")
		}
		return runLocalHarness(ctx, path, launch, stdin, stdout, stderr)
	}
	if launch.private && agent.LeavePrivate == nil {
		fmt.Fprintf(stderr, "--private does not work with %s yet\n", agent.Label)
		return 1
	}
	var local *localSession
	if launch.localModel != "" && !agents.OnlyRequestsInfo(launch.args) {
		var localCtx context.Context
		local, localCtx, err = startLocalSession(ctx, launch, stderr)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		defer local.close()
		ctx = localCtx
		if err := local.offer(launch.localModel, false); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
	}

	if agent.RoutesOnlyWhenSetUp() && !agents.OnlyRequestsInfo(launch.args) {
		// Their launches run on the setup in the agent's own config.
		if agents.ArgsContainFlag(launch.args, "--router") || agents.ArgsContainFlag(launch.args, "--pay") || agents.ArgsContainFlag(launch.args, "--default") {
			fmt.Fprintf(stderr, "%s routes on the setup in its own config; choose its router with `dari setup %s --cli --router <router>`\n", agent.Label, launch.name)
			return 1
		}
		if cli, _ := agent.Setup.IsSetUp(ctx); !cli {
			fmt.Fprintf(stderr, "%s routes through Dari only once it is set up; run `dari setup %s --cli` first\n", agent.Label, launch.name)
			return 1
		}
		// Its config names this computer's gateway, which launches start as
		// they do for every other agent. It routes on its own config, so a
		// gateway that will not start only warns.
		if err := startComputerGateway(ctx); err != nil {
			agentStep(stderr, fmt.Sprintf("Could not start this computer's gateway (%v); run `dari gateway start`", err))
		}
	}

	// A launch that only asks for help, and OpenClaw and Hermes, which route
	// on the setup in their own config, route nothing of their own.
	var key, baseURL string
	var models agents.Models
	// OpenClaw and Hermes route on the setup in their own config, so their
	// launches need no routing of their own.
	if !agents.OnlyRequestsInfo(launch.args) && !agent.RoutesOnlyWhenSetUp() {
		key, baseURL, models, err = resolveAgentRouting(ctx, &launch, stdin, stderr)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		if launch.localModel != "" && !slices.Contains(models.Menu(), launch.startPick()) {
			fmt.Fprintf(stderr, "This launch's router does not offer local %s. --local needs this computer's gateway: a launch through DARI_GATEWAY_URL does not use it, and one started before this version needs `dari gateway restart`.\n", launch.localModel)
			return 1
		}
		if local != nil {
			if models.ContextWindows == nil {
				models.ContextWindows = map[string]int{}
			}
			models.ContextWindows[launch.startPick()] = local.window
			models.SessionWindow = local.window
		}
	}
	var private agents.PrivateTool
	if launch.private && !agents.OnlyRequestsInfo(launch.args) {
		var end func()
		baseURL, private, end, err = startPrivateSession(ctx, launch, key, baseURL, models)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		defer end()
		agentStep(stderr, "Private: the agent runs on local "+launch.localModel+", and its requests stay on this computer until you let it leave private mode")
	}

	// Status lines render in the agent and in this launcher (Codex, Muse); both
	// read this. A standalone gateway reports nothing to hosted Activity, so
	// its launches lose the link, and a connected launch clears one inherited
	// from such a session.
	noActivityLink := ""
	if gw, err := standaloneGateway(); err == nil && gw != nil {
		noActivityLink = "1"
	}
	if err := os.Setenv(agents.NoActivityLinkEnv, noActivityLink); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}

	// Claude Code and Codex name their session to the commands they run, so a
	// commit they make is reported for their session.
	if agent.SessionEnv != "" && !agents.OnlyRequestsInfo(launch.args) {
		linkAgentCommits(ctx, stderr)
	}

	command, err := buildAgentCommand(path, launch, key, baseURL, models)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if private.Token != "" {
		if err := agent.LeavePrivate(&command, private); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
	}
	// Read cleanup at return time: catalog and display setup compose resources.
	defer func() {
		if command.Cleanup != nil {
			command.Cleanup()
		}
	}()
	if agent.Prepare != nil && !agents.OnlyRequestsInfo(launch.args) {
		if err := agent.Prepare(ctx, &command, launch.args, key, baseURL, models); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
	}
	// The launcher stays to end the local session, so it cannot be replaced.
	if launch.localModel != "" && command.Cleanup == nil {
		command.Cleanup = func() {}
	}
	return executeAgentCommand(ctx, launch.name, command, stdin, stdout, stderr)
}

func executeAgentCommand(ctx context.Context, name string, command agents.Command, stdin io.Reader, stdout, stderr io.Writer) int {
	if command.CanReplace() && inheritsStdio(stdin, stdout, stderr) {
		// The agent takes the launcher's place, so the pane's foreground process
		// is the agent itself. Environ dedupes the variables as os/exec would,
		// and a failed exec reports exactly what a failed start does.
		argv := append([]string{command.Path}, command.Args...)
		env := (&exec.Cmd{Env: command.Env}).Environ()
		if err := agents.ReplaceProcess(command.Path, argv, env); err != nil {
			fmt.Fprintf(stderr, "start %s: %v\n", name, &os.PathError{Op: "fork/exec", Path: command.Path, Err: err})
			return 1
		}
	}
	cmd := agents.AgentCommand(ctx, command.Path, command.Args...)
	cmd.Env = command.Env
	cmd.Stdin = stdin
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	run := cmd.Run
	if command.Run != nil {
		run = func() error { return command.Run(cmd) }
	}
	if err := run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		fmt.Fprintf(stderr, "start %s: %v\n", name, err)
		return 1
	}
	return 0
}

// inheritsStdio reports whether the agent would use the launcher's own
// standard streams, which only a process replacement hands over as they are.
func inheritsStdio(stdin io.Reader, stdout, stderr io.Writer) bool {
	return stdin == os.Stdin && stdout == os.Stdout && stderr == os.Stderr
}

// resolveAgentRouting returns the key and base URL a launch routes through. On
// a standalone gateway it makes no hosted calls and offers the gateway's
// models. Otherwise it signs in, sets up the agent's router, and uses that
// router through this computer's gateway, connected to the user's account; an
// experimental router's flag, which it takes out of the launch's arguments,
// launches on that router instead.
func resolveAgentRouting(ctx context.Context, launch *agentLaunch, stdin io.Reader, stderr io.Writer) (string, string, agents.Models, error) {
	choice, err := takeAgentRouterChoice(launch)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	if !launch.auto {
		settings, _, err := gateway.Load()
		if err != nil {
			return "", "", agents.Models{}, err
		}
		if id := settings.OrderedRouters[launch.name]; id != "" {
			if !strings.HasPrefix(id, orderedPrefix) || gatewayRouterIDPattern.MatchString(id) || choice.name != "" || launch.localModel != "" || launch.private || os.Getenv(gatewayURLEnv) != "" {
				return "", "", agents.Models{}, fmt.Errorf("Ordered routing conflicts with this override; use `dari setup %s --mode auto` first", launch.name)
			}
			gw, err := computerGateway(ctx, stdin, stderr)
			if err != nil {
				return "", "", agents.Models{}, err
			}
			agentStep(stderr, "Ordered: "+id+"; change with `dari setup "+launch.name+" --mode ordered`")
			_, err = readOrdered(gatewayClient(gw), ctx, id)
			if err != nil {
				return "", "", agents.Models{}, gatewayRouterError(err)
			}
			return gw.key, gw.url + "/" + id, orderedModels(), nil
		}
	}
	gw, err := agentGateway(ctx, stdin, stderr)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	if gw != nil {
		return resolveStandaloneRouting(ctx, gw, launch, choice, stdin, stderr)
	}
	return resolveConnectedRouting(ctx, launch, choice, stdin, stderr)
}

// resolveStandaloneRouting routes a launch through a gateway no Dari account
// is behind: its own routers and its own models.
func resolveStandaloneRouting(ctx context.Context, gw *gatewayConfig, launch *agentLaunch, choice agentRouterChoice, stdin io.Reader, stderr io.Writer) (string, string, agents.Models, error) {
	baseURL, err := gatewayAgentRouter(ctx, gw, launch, choice, stdin, stderr)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	models, err := gatewayAgentModels(ctx, gw, baseURL, *launch, stdin, stderr)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	// The launch starts on the user's saved pick; say so accurately.
	models.Saved = launch.startPick()
	models = reportGatewayModels(ctx, gw, baseURL, launch.name, models, stderr)
	if !launch.setup() && (launch.reconfigure || (choice.name != "" && choice.makeDefault)) {
		syncAgentSetup(ctx, launch.name, gw.key, baseURL, models, stderr)
	}
	return gw.key, baseURL, models, nil
}

// resolveConnectedRouting routes a launch through this computer's gateway,
// connected to the user's Dari account: it signs in, sets up the agent's
// router there, and uses it.
func resolveConnectedRouting(ctx context.Context, launch *agentLaunch, choice agentRouterChoice, stdin io.Reader, stderr io.Writer) (string, string, agents.Models, error) {
	// Onboarding pages follow one another on the alternate screen; their
	// summary prints once setup is done.
	holdAgentScreen()
	defer releaseAgentScreen()
	access, err := resolveAgentRoutingAccess(ctx, stdin, stderr)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	client, err := auth.OrgKeyClient(access.apiURL)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	var routerID string
	switch {
	case choice.name == "":
		routerID, err = ensureAgentRouter(ctx, launch.name, access, launch.reconfigure, stdin, stderr)
	case choice.file() || choice.routerID():
		routerID, err = useHostedRouter(ctx, client, launch.name, choice, stdin, stderr)
	default:
		var experiment *agentExperiment
		if experiment, err = lookupAgentExperiment(ctx, client, choice); err == nil {
			routerID, err = applyAgentExperiment(ctx, client, launch.name, *experiment, stdin, stderr)
		}
	}
	if err != nil {
		return "", "", agents.Models{}, err
	}
	baseURL := agentRoutingBaseURL(routerID)
	// The launch runs through this computer's gateway, which serves its plans
	// here and sends the rest on to the same router at Dari. Setup writes the
	// same route, so the agent run directly reaches a plan kept on this
	// computer as a launch does.
	key, url, err := onComputerRouting(ctx, access.key, baseURL, stderr)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	// Discovery must use the same agent identity as the requests it will make.
	models, err := routerModels(ctx, url, key, launch.name)
	if err != nil {
		return "", "", agents.Models{}, err
	}
	models.Saved = launch.startPick()
	// Without the Autorouting plan the launch starts on the router's first
	// model; the Accounts page is where the plan is bought.
	if !models.Routing && len(models.Enabled) > 0 && launch.localModel == "" {
		agentPrintln(stderr, fmt.Sprintf("Starting on %s. Switch models with /model, or run `dari accounts` to get auto-routing.", startModel(launch.name, models)))
	}
	reportAgentModels(launch.name, models, true, stderr)
	// The agent's router changed, or its models did: the agent run directly
	// follows, where it is set up.
	if !launch.setup() && (launch.reconfigure || choice.makeDefault || (choice.name != "" && agentUsesRouter(ctx, client, launch.name, routerID, stderr))) {
		syncAgentSetup(ctx, launch.name, key, url, models, stderr)
	}
	return key, url, models, nil
}

// onComputerRouting is the key and URL that reach the hosted router at
// baseURL through this computer's gateway, started and connected with
// hostedKey.
func onComputerRouting(ctx context.Context, hostedKey, baseURL string, stderr io.Writer) (string, string, error) {
	gw, err := launchGateway(ctx, hostedKey, stderr)
	if err != nil {
		return "", "", err
	}
	return gw.key, gw.url + strings.TrimPrefix(baseURL, routingBaseURL), nil
}

// agentUsesRouter reports whether the router is the agent's default, as it
// is once the launch's "Make It My Default" chose it. When that cannot be
// read, a set-up agent is told how to follow by hand.
func agentUsesRouter(ctx context.Context, client *api.Client, agent, routerID string, stderr io.Writer) bool {
	routers, err := listAgentRouters(ctx, client)
	if err != nil {
		if cli, desktop := agentSetUp(ctx, agent); cli || desktop {
			command := agentLaunch{name: agent, setupCLI: cli, setupDesktop: desktop}.setupCommand()
			agentPrintln(stderr, fmt.Sprintf("Could not check your default router (%v); if you made this one the default, run `%s`", err, command))
		}
		return false
	}
	router, ok := findAgentRouter(routers, func(router agentRouter) bool { return router.ID == routerID })
	return ok && slices.Contains(router.CodingAgents, agentSetups[agent].CodingAgent)
}

// startModel is the model a launch of agent starts on.
func startModel(name string, models agents.Models) string {
	if agent, _ := agentNamed(name); agent.StartModel != nil {
		return agent.StartModel(models)
	}
	return models.Default()
}

// reportAgentModels warns about model choices the router cannot serve.
func reportAgentModels(name string, models agents.Models, hosted bool, stderr io.Writer) {
	agent, _ := agentNamed(name)
	if agent.Warnings == nil {
		return
	}
	for _, warning := range agent.Warnings(models, hosted) {
		agentPrintln(stderr, warning)
	}
}

// launchedRoutingKeyEnv marks a DARI_ROUTING_API_KEY that a Dari launch set
// for its agent. A launch from inside that agent resolves the current org's
// key instead, since the inherited key belongs to the org the parent started in.
const launchedRoutingKeyEnv = "DARI_ROUTING_API_KEY_FROM_LAUNCH"

// userRoutingKey is the DARI_ROUTING_API_KEY the user set, ignoring one
// inherited from a parent launch.
func userRoutingKey() string {
	if os.Getenv(launchedRoutingKeyEnv) != "" {
		return ""
	}
	return strings.TrimSpace(os.Getenv(agents.RoutingAPIKeyEnv))
}

// explicitRoutingKey is userRoutingKey, said aloud when set.
func explicitRoutingKey(stderr io.Writer) string {
	key := userRoutingKey()
	if key != "" {
		agentStep(stderr, "Using "+agents.RoutingAPIKeyEnv+" from the environment; unset it to use your current org's key")
	}
	return key
}

func resolveAgentRoutingKeyForScope(
	ctx context.Context,
	apiURL string,
	scope string,
	stderr io.Writer,
) (string, error) {
	if key := explicitRoutingKey(stderr); key != "" {
		return key, nil
	}
	key, created, err := state.EnsureRoutingKey(scope, func() (string, error) {
		return createAgentRoutingKey(ctx, apiURL)
	})
	if err != nil {
		return "", err
	}
	if created {
		agentStep(stderr, "Routing key created")
	}
	return key, nil
}

func agentKeyScope(ctx context.Context, apiURL string, stdin io.Reader, stderr io.Writer) (string, error) {
	if managementKey := auth.EnvAPIKeyValue(); managementKey != "" {
		digest := sha256.Sum256([]byte(managementKey))
		return apiURL + "|key:" + hex.EncodeToString(digest[:8]), nil
	}

	s, err := state.Load()
	if err != nil {
		return "", err
	}
	if !api.URLsMatch(s.APIURL, apiURL) || s.CurrentOrg() == nil {
		if !agentInputIsTerminal(stdin) {
			agentStep(stderr, "Connecting this computer's gateway to Dari needs a browser sign-in. To use only this computer's accounts, connect one with `dari accounts` first")
		}
		s, err = loginWithBrowser(ctx, apiURL, stdin, stderr, "Sign in to set up your coding agents")
		if err != nil {
			return "", err
		}
	}
	org := s.CurrentOrg()
	if org == nil {
		return "", auth.ErrNoCurrentOrg
	}
	if org.APIKey == "" {
		s, _, err = auth.ListOrganizations(ctx, apiURL)
		if err != nil {
			return "", err
		}
		org = s.CurrentOrg()
		if org == nil {
			return "", auth.ErrNoCurrentOrg
		}
	}
	return apiURL + "|org:" + org.ID, nil
}

func createAgentRoutingKey(ctx context.Context, apiURL string) (string, error) {
	key, err := issueAgentRoutingKey(ctx, apiURL)
	httpErr := api.AsHTTPError(err)
	if httpErr != nil && httpErr.Status == http.StatusUnauthorized && auth.EnvAPIKeyValue() == "" {
		// The managed key was refused: replace it.
		if s, loadErr := state.Load(); loadErr == nil {
			if org := s.CurrentOrg(); org != nil && auth.ReplaceOrgKey(ctx, apiURL, org.ID, org.APIKey) == nil {
				key, err = issueAgentRoutingKey(ctx, apiURL)
			}
		}
	}
	if err != nil {
		return "", api.HumanError(err)
	}
	if strings.TrimSpace(key) == "" {
		return "", errors.New("Dari returned an empty Routing key")
	}
	return key, nil
}

func issueAgentRoutingKey(ctx context.Context, apiURL string) (string, error) {
	client, err := auth.OrgKeyClient(apiURL)
	if err != nil {
		return "", err
	}
	hostname, _ := os.Hostname()
	label := "Dari coding agents"
	if hostname != "" {
		label += " (" + hostname + ")"
	}
	var issued struct {
		APIKey string `json:"api_key"`
	}
	err = client.Do(
		ctx,
		http.MethodPost,
		"/v1/organizations/current/api-keys",
		map[string]string{"label": label, "key_type": "routing"},
		&issued,
	)
	return issued.APIKey, err
}

// buildAgentCommand is the agent's command, routed through baseURL with key.
// A launch that routes nothing (no baseURL) runs the agent as it is.
func buildAgentCommand(path string, launch agentLaunch, key, baseURL string, models agents.Models) (agents.Command, error) {
	command := agents.Command{Path: path, Args: launch.args, Env: os.Environ()}
	agent, ok := agentNamed(launch.name)
	if !ok {
		return agents.Command{}, fmt.Errorf("unsupported coding agent %q", launch.name)
	}
	if baseURL == "" {
		return command, nil
	}
	command.Env = agents.WithEnvironment(command.Env, map[string]string{
		agents.RoutingAPIKeyEnv: key, agents.RoutingBaseURLEnv: baseURL, launchedRoutingKeyEnv: "1",
	})
	// Without Configure, launches run on the setup `dari setup <agent> --cli`
	// wrote into the agent's own config.
	if agent.Configure != nil {
		if err := agent.Configure(&command, key, baseURL, models); err != nil {
			return agents.Command{}, err
		}
	}
	return command, nil
}

func agentRoutingBaseURL(routerID string) string {
	baseURL := routingBaseURL
	if routerID != "" && routerID != "default" {
		baseURL += "/" + routerID
	}
	return baseURL
}
