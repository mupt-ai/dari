package cli

import (
	"context"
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
		var mode, url, key, autoRoutingKey string
		cmd := &cobra.Command{
			Use:   "gateway",
			Short: "Choose a routing mode and manage the local gateway",
			Long: "Launches run through a gateway on this computer. Hosted, it serves your plans here\n" +
				"and hands the rest to Dari; Fully local, it calls providers directly. Self-hosted\n" +
				"launches use your team's gateway instead. Choose with `dari gateway setup`.\n\n" +
				"Launches start this computer's gateway on their own. Agents run directly after\n" +
				"`dari setup <agent> --cli` route through it too: on macOS it then starts when you\n" +
				"log in, and elsewhere `start` it after a restart. Use `dari accounts` for\n" +
				"accounts and keys supported by the selected mode. Activity and team analytics\n" +
				"require Hosted mode.",
		}
		cmd.AddCommand(
			&cobra.Command{
				Use:   "setup",
				Short: "Choose hosted, fully local, or self-hosted routing",
				Long: "Choose where coding agents route. Without --mode this opens the menu, which needs a terminal.\n" +
					"With --mode it saves the choice without a terminal, for scripts and agents:\n" +
					"  dari gateway setup --mode hosted\n" +
					"  dari gateway setup --mode local [--auto-routing-key KEY]\n" +
					"  dari gateway setup --mode self-hosted --url URL --key KEY",
				Args: cobra.NoArgs,
				RunE: func(cmd *cobra.Command, _ []string) error {
					if mode == "" {
						return runGatewaySetup(cmd.Context(), cmd.InOrStdin(), cmd.ErrOrStderr())
					}
					return setGatewayModeFromFlags(cmd.Context(), mode, url, key, autoRoutingKey, cmd.InOrStdin(), cmd.ErrOrStderr())
				},
			},
			newGatewayStatusCmd(),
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
						return errors.New("agents route through a self-hosted gateway, which runs elsewhere; nothing to start here")
					}
					_, err = computerGateway(cmd.Context(), cmd.InOrStdin(), cmd.ErrOrStderr(), false)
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
		for _, sub := range cmd.Commands() {
			if sub.Name() != "setup" {
				continue
			}
			sub.Flags().StringVar(&mode, "mode", "", "hosted, local, or self-hosted; omit for the menu")
			sub.Flags().StringVar(&url, "url", "", "self-hosted: the gateway's URL")
			sub.Flags().StringVar(&key, "key", "", "self-hosted: one of the gateway's DARI_GATEWAY_KEYS")
			sub.Flags().StringVar(&autoRoutingKey, "auto-routing-key", "", "local: Dari API key for auto-routing")
		}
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

// localGateway is the saved local gateway, or an error naming how to choose
// one.
func localGateway() (*gatewayConfig, error) {
	settings, ok, err := gateway.Load()
	if err != nil {
		return nil, err
	}
	if !ok || settings.Mode != gateway.ModeLocal {
		return nil, errors.New("routing is not set to a local gateway; choose Fully local with `dari gateway setup`")
	}
	return &gatewayConfig{url: gateway.LocalURL(), key: settings.LocalKey, local: true, settings: settings}, nil
}

func newGatewayStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show where coding agents route",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			out := cmd.OutOrStdout()
			gw, err := currentGateway()
			if err != nil {
				return err
			}
			running := "stopped"
			if gateway.Healthy(cmd.Context()) {
				running = "running"
			}
			// This computer's gateway, which Hosted and Fully local launches run through.
			printComputerGateway := func() {
				if version := gateway.InstalledVersion(); version != "" {
					fmt.Fprintf(out, "Version:   v%s\n", version)
				}
				dir, _ := gateway.Dir()
				fmt.Fprintf(out, "Data:      %s\n", dir)
				if log, err := gateway.LogPath(); err == nil {
					fmt.Fprintf(out, "Log:       %s\n", log)
				}
			}
			switch {
			case gw == nil:
				fmt.Fprintln(out, "Mode:      Hosted")
				fmt.Fprintf(out, "Endpoint:  %s, then %s\n", gateway.LocalURL(), routingBaseURL)
				fmt.Fprintf(out, "Runtime:   local gateway %s, connected to Dari\n", running)
				fmt.Fprintln(out, "Activity:  available")
				printComputerGateway()
			case gw.local:
				autorouting := "off (add a Dari API key with `dari accounts auto-routing`)"
				if gw.settings.AutoRoutingKey != "" {
					autorouting = "on"
				}
				fmt.Fprintln(out, "Mode:      Fully local")
				fmt.Fprintf(out, "Endpoint:  %s\n", gw.url)
				fmt.Fprintf(out, "Runtime:   local gateway %s\n", running)
				fmt.Fprintln(out, "Activity:  served by the gateway")
				fmt.Fprintf(out, "Hosted:    %s (`dari router`, `api-keys`, `org` act on it)\n", hostedAccount())
				fmt.Fprintf(out, "Auto-routing: %s\n", autorouting)
				printComputerGateway()
			default:
				source := "saved settings"
				if os.Getenv(gatewayURLEnv) != "" {
					source = gatewayURLEnv
				}
				fmt.Fprintln(out, "Mode:      Self-hosted")
				fmt.Fprintf(out, "Endpoint:  %s\n", gw.url)
				fmt.Fprintln(out, "Runtime:   external gateway")
				fmt.Fprintln(out, "Activity:  served by the gateway")
				fmt.Fprintf(out, "Hosted:    %s (`dari router`, `api-keys`, `org` act on it)\n", hostedAccount())
				fmt.Fprintf(out, "Configured via: %s\n", source)
			}
			return nil
		},
	}
}
