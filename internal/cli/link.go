package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/auth"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
)

// Pairing this computer to Dari Link lets apps the user approves in Link use
// the plans on it: hosted Dari forwards those requests over a relay to this
// computer's gateway, which serves them with tokens that never leave it.

// loadLoginItem starts the login item now. Tests replace it so none touches
// this computer's launchd.
var loadLoginItem = gateway.LoadLoginItem

type linkPairing struct {
	DeviceToken string `json:"device_token"`
	RelayURL    string `json:"relay_url"`
	User        struct {
		Email string `json:"email"`
	} `json:"user"`
}

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, gf *globalFlags) {
		cmd := &cobra.Command{
			Use:   "link",
			Short: "Serve Dari Link apps from the plans on this computer",
			Long: "Pair this computer with your Dari account so apps you approve in Dari Link can use\n" +
				"the plans on it. Your plan tokens stay on this computer; it serves Link requests\n" +
				"while it is on. Signed in with `dari auth login`, it serves them without pairing.",
		}
		var pairURL string
		pair := &cobra.Command{
			Use:   "pair CODE",
			Short: "Pair this computer with the code Dari Link shows",
			Args:  cobra.ExactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				return runLinkPair(cmd.Context(), args[0], pairURL, cmd.OutOrStdout(), cmd.ErrOrStderr())
			},
		}
		pair.Flags().StringVar(&pairURL, "url", "", "Dari routing service to pair with")
		var asJSON bool
		status := &cobra.Command{
			Use:   "status",
			Short: "Show whether this computer serves Dari Link",
			Args:  cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				return runLinkStatus(cmd.Context(), asJSON, cmd.OutOrStdout())
			},
		}
		status.Flags().BoolVar(&asJSON, "json", false, "print JSON")
		cmd.AddCommand(pair, status, newLinkComputersCmd(gf),
			&cobra.Command{
				Use:   "unpair",
				Short: "Stop serving Dari Link and forget the pairing",
				Args:  cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					return runLinkUnpair(cmd.Context(), cmd.OutOrStdout(), cmd.ErrOrStderr())
				},
			},
			&cobra.Command{
				Use:   "pause",
				Short: "Stop serving Dari Link until you resume",
				Args:  cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					return setLinkPaused(cmd.Context(), true, cmd.OutOrStdout(), cmd.ErrOrStderr())
				},
			},
			&cobra.Command{
				Use:    "keep",
				Short:  "Start this computer's gateway at login from this dari",
				Hidden: true,
				Args:   cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					// For Dari for Mac: a paired computer whose login item runs
					// another copy's dari points it here, and it tries again
					// when this fails. Nothing else changes.
					return keepGateway()
				},
			},
			&cobra.Command{
				Use:   "resume",
				Short: "Serve Dari Link again",
				Args:  cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					return setLinkPaused(cmd.Context(), false, cmd.OutOrStdout(), cmd.ErrOrStderr())
				},
			},
		)
		root.AddCommand(cmd)
	})
}

func runLinkPair(ctx context.Context, code, base string, stdout, stderr io.Writer) error {
	code = strings.ToUpper(strings.TrimSpace(code))
	if code == "" {
		return errors.New("enter the pairing code Dari Link shows")
	}
	base = strings.TrimRight(strings.TrimSpace(base), "/")
	if base == "" {
		base = routingBaseURL
	}
	if _, err := normalizeGatewayURL(base); err != nil {
		return fmt.Errorf("--url: %w", err)
	}
	computer, err := computerGatewayConfig()
	if err != nil {
		return err
	}
	settings := computer.settings
	if err := gateway.EnsureIdentity(&settings); err != nil {
		return err
	}
	var pairing linkPairing
	err = api.New(base).Do(ctx, http.MethodPost, "/v1/link/devices/pair", map[string]string{
		"code":       code,
		"gateway_id": settings.GatewayID,
		"name":       gateway.ComputerName(),
		"platform":   runtime.GOOS,
		"version":    cliVersion,
	}, &pairing)
	var httpErr *api.HTTPError
	if errors.As(err, &httpErr) && (httpErr.Status == http.StatusNotFound || httpErr.Status == http.StatusGone || httpErr.Status == http.StatusBadRequest) {
		return errors.New("that code is expired or was already used; get a new one from Dari Link")
	}
	if err != nil {
		return fmt.Errorf("pair this computer: %w", err)
	}
	if pairing.DeviceToken == "" || pairing.RelayURL == "" {
		return errors.New("pair this computer: the response has no device token or relay URL")
	}
	settings.LinkURL = base
	settings.LinkDeviceToken = pairing.DeviceToken
	settings.LinkRelayURL = strings.TrimRight(pairing.RelayURL, "/")
	settings.LinkUserEmail = pairing.User.Email
	settings.LinkPaused = false
	if err := gateway.Save(settings); err != nil {
		return err
	}
	if err := startComputerGateway(ctx); err != nil {
		return err
	}
	keepGatewayRunning(stderr)
	if pairing.User.Email != "" {
		fmt.Fprintf(stdout, "Paired with %s. This computer serves your Dari Link apps while it is on.\n", pairing.User.Email)
	} else {
		fmt.Fprintln(stdout, "Paired. This computer serves your Dari Link apps while it is on.")
	}
	return nil
}

// keepGatewayRunning makes launchd keep this computer's gateway running from
// now on, so a paired computer serves Link without anyone starting it.
func keepGatewayRunning(stderr io.Writer) {
	if err := keepGateway(); err != nil {
		agentPrintln(stderr, fmt.Sprintf("Could not keep this computer's gateway running (%v); run `dari gateway start` after a restart", err))
	}
}

func keepGateway() error {
	executable, err := agents.StatusExecutable()
	if err == nil {
		_, err = installLoginItem(executable)
	}
	if err == nil {
		err = loadLoginItem()
	}
	return err
}

// linkStatus is `dari link status --json`, which the Dari menu bar app reads.
type linkStatus struct {
	// Paired is whether this computer has a pairing; SignedIn whether the CLI
	// is signed in, which serves Link without one.
	Paired   bool `json:"paired"`
	SignedIn bool `json:"signed_in"`
	Paused   bool `json:"paused"`
	// Gateway is "running" or "stopped"; Relay "connected", "connecting",
	// "off", or "refused" (this computer was removed from Dari Link, or its
	// pairing ended), as the running gateway reports it.
	Gateway   string          `json:"gateway"`
	Relay     string          `json:"relay"`
	UserEmail string          `json:"user_email,omitempty"`
	Device    linkStatusOwner `json:"device"`
	// AddPlanURL opens Dari Link's page for adding a plan to this computer.
	AddPlanURL string          `json:"add_plan_url"`
	Plans      json.RawMessage `json:"plans"`
	// Built on this computer for the desktop. Never included in Link relay frames.
	LocalLimits map[string][]limitRow `json:"local_limits,omitempty"`
	Serving     json.RawMessage       `json:"serving,omitempty"`
}

type linkStatusOwner struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// deviceStatus is the gateway's GET /v1/device/status.
type deviceStatus struct {
	Relay     string          `json:"relay"`
	UserEmail string          `json:"user_email"`
	Device    linkStatusOwner `json:"device"`
	Plans     json.RawMessage `json:"plans"`
	Serving   json.RawMessage `json:"serving"`
}

func readLinkStatus(ctx context.Context) (linkStatus, error) {
	settings, _, err := gateway.Load()
	if err != nil {
		return linkStatus{}, err
	}
	base := settings.LinkURL
	if base == "" {
		base = routingBaseURL
	}
	signedIn, email := cliSignIn()
	if settings.LinkDeviceToken != "" {
		email = settings.LinkUserEmail
	}
	status := linkStatus{
		Paired:     settings.LinkDeviceToken != "",
		SignedIn:   signedIn,
		Paused:     settings.LinkPaused,
		Gateway:    "stopped",
		Relay:      "off",
		UserEmail:  email,
		Device:     linkStatusOwner{ID: settings.GatewayID, Name: gateway.ComputerName()},
		AddPlanURL: base + "/v1/link/connections/add",
		Plans:      json.RawMessage("[]"),
	}
	if !gateway.Healthy(ctx) {
		return status, nil
	}
	status.Gateway = "running"
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var device deviceStatus
	if err := api.New(gateway.LocalURL()).WithBearer(settings.LocalKey).Do(ctx, http.MethodGet, "/v1/device/status", nil, &device); err != nil {
		// A gateway without device status serves no Link.
		return status, nil
	}
	status.Relay = cmpOr(device.Relay, "off")
	status.UserEmail = cmpOr(status.UserEmail, device.UserEmail)
	if device.Device.ID != "" {
		status.Device = device.Device
	}
	if len(device.Plans) > 0 && string(device.Plans) != "null" {
		status.Plans = device.Plans
		status.LocalLimits = desktopLimits(device.Plans, time.Now())
	}
	status.Serving = device.Serving
	return status, nil
}

// Polling local status reads only the gateway cache. A refresh from either
// desktop or `accounts limits` updates that same cache for both.
func desktopLimits(raw json.RawMessage, now time.Time) map[string][]limitRow {
	var plans []struct {
		ID             string                    `json:"id"`
		Provider       string                    `json:"provider"`
		SignIn         string                    `json:"sign_in"`
		NeedsReconnect bool                      `json:"needs_reconnect"`
		Usage          []subscriptionUsageWindow `json:"usage"`
		ObservedAt     *string                   `json:"usage_observed_at"`
		Until          *string                   `json:"unavailable_until"`
		Holds          []subscriptionModelHold   `json:"model_holds"`
	}
	if json.Unmarshal(raw, &plans) != nil {
		return nil
	}
	result := make(map[string][]limitRow)
	for _, p := range plans {
		if p.Provider == "local" || p.ID == "" {
			continue
		}
		plan := subscriptionCredential{NeedsReconnect: p.NeedsReconnect, OAuthProvider: p.Provider, SafeMetadata: map[string]string{"sign_in": p.SignIn},
			Usage: &subscriptionUsage{Windows: p.Usage, ObservedAt: p.ObservedAt}, UnavailableUntil: p.Until, ModelHolds: p.Holds}
		result[p.ID] = limitsFor(plan, now).displayRows(now)
	}
	return result
}

func cmpOr(first, second string) string {
	if first != "" {
		return first
	}
	return second
}

func runLinkStatus(ctx context.Context, asJSON bool, stdout io.Writer) error {
	status, err := readLinkStatus(ctx)
	if err != nil {
		return err
	}
	if asJSON {
		encoder := json.NewEncoder(stdout)
		encoder.SetIndent("", "  ")
		return encoder.Encode(status)
	}
	switch {
	case !status.Paired && !status.SignedIn:
		fmt.Fprintln(stdout, "Not paired. Run `dari link pair CODE` with the code Dari Link shows.")
		return nil
	case status.Paused:
		fmt.Fprintln(stdout, "Link:      paused (`dari link resume` to serve again)")
	case status.Gateway != "running":
		fmt.Fprintln(stdout, "Link:      off (the gateway is stopped; `dari gateway start`)")
	case status.Relay == "refused":
		fmt.Fprintln(stdout, "Link:      off (this computer was removed from Dari Link; sign in from Dari for Mac, or `dari link pair CODE`, to bring it back)")
	default:
		fmt.Fprintf(stdout, "Link:      %s\n", status.Relay)
	}
	if status.UserEmail != "" {
		fmt.Fprintf(stdout, "Account:   %s\n", status.UserEmail)
	}
	fmt.Fprintf(stdout, "Computer:  %s\n", status.Device.Name)
	var plans []struct {
		Provider string `json:"provider"`
		Name     string `json:"name"`
		Label    string `json:"label"`
	}
	_ = json.Unmarshal(status.Plans, &plans)
	for index, plan := range plans {
		label := "Plans:     "
		if index > 0 {
			label = "           "
		}
		fmt.Fprintf(stdout, "%s%s\n", label, cmpOr(plan.Label, cmpOr(plan.Name, plan.Provider)))
	}
	return nil
}

func runLinkUnpair(ctx context.Context, stdout, stderr io.Writer) error {
	settings, ok, err := gateway.Load()
	if err != nil {
		return err
	}
	if !ok || settings.LinkDeviceToken == "" {
		fmt.Fprintln(stdout, "This computer is not paired.")
		return nil
	}
	base := cmpOr(settings.LinkURL, routingBaseURL)
	err = api.New(base).WithBearer(settings.LinkDeviceToken).Do(ctx, http.MethodPost, "/v1/link/devices/unpair", nil, nil)
	var httpErr *api.HTTPError
	if err != nil && !(errors.As(err, &httpErr) && (httpErr.Status == http.StatusUnauthorized || httpErr.Status == http.StatusForbidden)) {
		// Forget it here anyway: the token is no longer kept, and Dari Link
		// can remove the computer from its connections page.
		agentPrintln(stderr, fmt.Sprintf("Could not tell Dari this computer left (%v); remove it from Dari Link's connections page", err))
	}
	settings.LinkURL, settings.LinkDeviceToken, settings.LinkRelayURL, settings.LinkUserEmail = "", "", "", ""
	settings.LinkPaused = false
	if err := gateway.Save(settings); err != nil {
		return err
	}
	if gateway.Healthy(ctx) {
		if err := startComputerGateway(ctx); err != nil {
			return err
		}
	}
	syncLoginItem(ctx, stderr)
	fmt.Fprintln(stdout, "Unpaired. This computer no longer serves Dari Link.")
	return nil
}

func setLinkPaused(ctx context.Context, paused bool, stdout, stderr io.Writer) error {
	settings, _, err := gateway.Load()
	if err != nil {
		return err
	}
	settings.LinkPaused = paused
	if err := gateway.Save(settings); err != nil {
		return err
	}
	if err := startComputerGateway(ctx); err != nil {
		return err
	}
	if paused {
		fmt.Fprintln(stdout, "Paused. This computer no longer serves Dari Link until you resume.")
	} else {
		fmt.Fprintln(stdout, "Resumed. This computer serves Dari Link again.")
	}
	return nil
}

// newLinkComputersCmd lists the computers paired to the user's Dari account,
// and names one.
func newLinkComputersCmd(gf *globalFlags) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "computers",
		Short: "List the computers that hold your plans",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var resp map[string]any
			if err := linkRequest(cmd, gf, http.MethodGet, "/v1/link/devices", nil, &resp); err != nil {
				return err
			}
			return printJSON(resp)
		},
	}
	cmd.AddCommand(&cobra.Command{
		Use:   "rename <computer_id> <name>",
		Short: "Name a computer; \"\" goes back to the computer's own name",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			var device struct {
				Name string `json:"name"`
			}
			body := map[string]any{"name": args[1]}
			if err := linkRequest(cmd, gf, http.MethodPut, "/v1/link/devices/"+url.PathEscape(args[0]), body, &device); err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Named %s\n", device.Name)
			return nil
		},
	})
	cmd.AddCommand(&cobra.Command{
		Use:   "remove <computer_id>",
		Short: "Remove a computer from Dari Link; one that is on has its plans signed out",
		Long: "Removes one of your computers from Dari Link. A computer that is on has its plans signed out,\n" +
			"so they stop serving your apps and the agents you run there. One that is off keeps its plans\n" +
			"signed in; they stop serving your apps until you pair it again with `dari link pair CODE`.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := linkRequest(cmd, gf, http.MethodDelete, "/v1/link/devices/"+url.PathEscape(args[0]), nil, nil); err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Removed %s\n", args[0])
			return nil
		},
	})
	return cmd
}

// linkRequest calls the routing service's Dari Link routes with your key.
func linkRequest(cmd *cobra.Command, gf *globalFlags, method, path string, body, out any) error {
	apiURL, err := gf.resolveAPIURL()
	if err != nil {
		return err
	}
	client, err := auth.OrgKeyClient(apiURL)
	if err != nil {
		return err
	}
	client.BaseURL = activityBaseURL(apiURL)
	return client.Do(cmd.Context(), method, path, body, out)
}
