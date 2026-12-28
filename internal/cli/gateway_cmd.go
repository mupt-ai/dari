package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/gateway"
)

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, gf *globalFlags) {
		cmd := &cobra.Command{
			Use:   "gateway",
			Short: "Manage this computer's gateway",
			Long: "Every launch runs through a gateway on this computer. Signed in, it serves your plans here\n" +
				"and hands the rest to Dari; signed out, it calls providers directly with the plans and keys\n" +
				"you connected, and nothing reaches Dari. DARI_GATEWAY_URL and DARI_GATEWAY_KEY point launches\n" +
				"at your team's gateway instead.\n\n" +
				"Launches start this computer's gateway on their own. Agents run directly after\n" +
				"`dari setup <agent> --cli` route through it too: on macOS it then starts when you\n" +
				"log in, and elsewhere `start` it after a restart. Use `dari accounts` for plans and\n" +
				"keys. Activity and team analytics need a sign-in.",
		}
		cmd.AddCommand(
			newGatewayStatusCmd(),
			newGatewayInfoCmd(),
			&cobra.Command{
				Use:   "start",
				Short: "Start this computer's gateway in the background",
				Args:  cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					selfHosted, err := selfHostedGateway()
					if err != nil {
						return err
					}
					if selfHosted {
						return errors.New("DARI_GATEWAY_URL points agents at a gateway that runs elsewhere; nothing to start here")
					}
					_, err = computerGateway(cmd.Context(), cmd.InOrStdin(), cmd.ErrOrStderr())
					return err
				},
			},
			&cobra.Command{
				Use:    "run",
				Short:  "Keep this computer's gateway running (what the login item runs)",
				Hidden: true,
				Args:   cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					executable, err := os.Executable()
					if err != nil {
						return err
					}
					return keepComputerGatewayRunning(cmd.Context(), executable, cmd.ErrOrStderr())
				},
			},
			&cobra.Command{
				Use:   "stop",
				Short: "Stop this computer's gateway",
				Args:  cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					stopped, err := gateway.Stop(cmd.Context())
					if err == nil && !stopped {
						fmt.Fprintln(cmd.ErrOrStderr(), "The local gateway is not running")
					}
					return err
				},
			},
		)
		root.AddCommand(cmd)
	})
}

// keepComputerGatewayRunning starts this computer's gateway, and again
// whenever it stops or its settings change, until ctx ends. launchd runs it
// at login and restarts it if it exits.
//
// It exits once executable, the CLI it runs as, is replaced, so launchd
// restarts it on the new one. Left running, the old CLI would put its own
// gateway version back after each launch of the new one installed the new
// gateway, so every launch would download the gateway and restart it.
func keepComputerGatewayRunning(ctx context.Context, executable string, stderr io.Writer) error {
	started, err := os.Stat(executable)
	if err != nil {
		return err
	}
	for {
		if now, err := os.Stat(executable); err != nil || !os.SameFile(started, now) || !now.ModTime().Equal(started.ModTime()) {
			return nil
		}
		gateway.ScheduleUpdate(cliVersion)
		if err := startComputerGateway(ctx); err != nil {
			fmt.Fprintln(stderr, err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(gatewayCheckInterval):
		}
	}
}

// gatewayCheckInterval is how often the login item checks the gateway.
var gatewayCheckInterval = 15 * time.Second

// localGateway is this computer's gateway while it runs standalone: its
// auto-routing and provider keys apply only then, since signed in, Dari's
// account supplies them.
func localGateway() (*gatewayConfig, error) {
	gw, err := standaloneGateway()
	switch {
	case err != nil:
		return nil, err
	case gw == nil:
		return nil, errors.New("this computer's gateway is connected to your Dari account, which supplies auto-routing and provider keys; use `dari accounts provider`, or sign out with `dari auth logout`")
	case !gw.local:
		return nil, errors.New("DARI_GATEWAY_URL points at a gateway that runs elsewhere; its operator sets its keys")
	}
	return gw, nil
}

func newGatewayStatusCmd() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "status",
		Short: "Show where coding agents route",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			out := cmd.OutOrStdout()
			if asJSON {
				status, err := readComputerStatus(cmd.Context())
				if err != nil {
					return err
				}
				encoder := json.NewEncoder(out)
				encoder.SetIndent("", "  ")
				return encoder.Encode(status)
			}
			gw, err := standaloneGateway()
			if err != nil {
				return err
			}
			running := "stopped"
			if gateway.Healthy(cmd.Context()) {
				running = "running"
			}
			// This computer's gateway, which every launch runs through.
			printComputerGateway := func() {
				if version := gateway.InstalledVersion(); version != "" {
					// After an update the one serving may still be the previous
					// version. Only what is so is said, not when it changes.
					serving := ""
					if old := gateway.RunningVersion(); running == "running" && old != "" && old != version {
						serving = fmt.Sprintf(" installed, v%s serving", old)
					}
					fmt.Fprintf(out, "Version:   v%s%s\n", version, serving)
				}
				dir, _ := gateway.Dir()
				fmt.Fprintf(out, "Data:      %s\n", dir)
				if log, err := gateway.LogPath(); err == nil {
					fmt.Fprintf(out, "Log:       %s\n", log)
				}
			}
			switch {
			case gw == nil:
				fmt.Fprintf(out, "Endpoint:  %s, then %s\n", gateway.LocalURL(), routingBaseURL)
				fmt.Fprintf(out, "Runtime:   local gateway %s, connected to Dari\n", running)
				fmt.Fprintln(out, "Activity:  available")
				printComputerGateway()
			case gw.local:
				autorouting := "off (add a Dari API key with `dari accounts auto-routing`)"
				if gw.settings.AutoRoutingKey != "" {
					autorouting = "on"
				}
				fmt.Fprintf(out, "Endpoint:  %s\n", gw.url)
				fmt.Fprintf(out, "Runtime:   local gateway %s, not signed in to Dari\n", running)
				fmt.Fprintln(out, "Activity:  served by the gateway")
				fmt.Fprintf(out, "Auto-routing: %s\n", autorouting)
				printComputerGateway()
			default:
				fmt.Fprintf(out, "Endpoint:  %s\n", gw.url)
				fmt.Fprintln(out, "Runtime:   external gateway")
				fmt.Fprintln(out, "Activity:  served by the gateway")
				fmt.Fprintf(out, "Hosted:    %s (`dari router`, `api-keys`, `org` act on it)\n", hostedAccount())
				fmt.Fprintf(out, "Configured via: %s\n", gatewayURLEnv)
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print this computer's gateway and the plans on it as JSON")
	return cmd
}
