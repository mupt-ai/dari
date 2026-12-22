package cli

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/selfupdate"
)

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, gf *globalFlags) {
		root.AddCommand(newUpdateCmd(gf))
	})
}

func newUpdateCmd(gf *globalFlags) *cobra.Command {
	var (
		checkOnly                  bool
		force                      bool
		automatic, enable, disable bool
	)
	cmd := &cobra.Command{
		Use:   "update",
		Short: "Update the dari CLI to the latest release.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if enable || disable {
				if enable {
					exe, err := os.Executable()
					if err != nil {
						return err
					}
					if !selfupdate.Managed(exe) {
						return fmt.Errorf("automatic updates require an unpinned install from install.sh or the Windows app")
					}
				}
				if err := selfupdate.SetAutomatic(enable); err != nil {
					return err
				}
				return printJSON(map[string]bool{"automatic_updates": enable})
			}
			if automatic {
				ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Minute)
				defer cancel()
				version, err := gateway.AutoUpdate(ctx, gf.version, gateway.Hosted{URL: routingBaseURL, Key: userRoutingKey()})
				if err != nil {
					return err
				}
				if version != "" {
					if err := syncDesktop(ctx, version); err != nil {
						fmt.Fprintln(cmd.ErrOrStderr(), err)
					}
				}
				return printJSON(map[string]bool{"updated": version != ""})
			}
			if checkOnly {
				ctx, cancel := context.WithTimeout(cmd.Context(), 10*time.Second)
				defer cancel()
				release, err := selfupdate.NewClient(gf.version).Latest(ctx)
				if err != nil {
					return err
				}
				return printJSON(map[string]any{
					"current_version":  gf.version,
					"latest_version":   release.Version,
					"update_available": selfupdate.IsReleaseVersion(gf.version) && selfupdate.IsNewerVersion(release.Version, gf.version),
					"release_url":      nilIfEmpty(release.URL),
				})
			}

			if runtime.GOOS == "darwin" {
				exe, err := os.Executable()
				if err != nil {
					return err
				}
				if strings.Contains(exe, ".app/Contents/") {
					return fmt.Errorf("this CLI is part of a signed app; choose Check For Updates in Dari")
				}
			}
			if runtime.GOOS == "windows" {
				exe, err := os.Executable()
				if err != nil {
					return err
				}
				if force || !selfupdate.Eligible(gf.version, exe) || os.Getenv("DARI_CLI") != "" {
					return fmt.Errorf("enable automatic updates in Dari for Windows or install the bundle from https://dari.dev/download/windows")
				}
				// Only the tray can safely wait for pairing to finish and relaunch itself.
				if err := selfupdate.RequestCheck(); err != nil {
					return err
				}
				tray := exec.Command(selfupdate.TrayPath(exe), "--sync-update")
				if err := tray.Start(); err != nil {
					return err
				}
				_ = tray.Process.Release()
				return printJSON(map[string]bool{"desktop_update_requested": true})
			}
			// Read before the file is replaced: Linux then names the old one.
			exe, err := os.Executable()
			if err != nil {
				return err
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Minute)
			defer cancel()
			result, err := selfupdate.Update(ctx, gf.version, selfupdate.UpdateOptions{
				Force:  force,
				Stdout: cmd.OutOrStdout(),
				Stderr: cmd.ErrOrStderr(),
			})
			if err != nil {
				return err
			}
			version := gf.version
			if result.Updated {
				version = result.LatestVersion
			}
			if err := syncDesktop(ctx, version); err != nil {
				fmt.Fprintln(cmd.ErrOrStderr(), err)
			}
			// Sessions already open move to the new gateway now, not at the
			// next launch. The CLI just installed starts the one it came with.
			if gateway.Healthy(ctx) {
				start := exec.CommandContext(ctx, exe, "gateway", "start")
				start.Stderr = cmd.ErrOrStderr()
				if err := start.Run(); err != nil {
					fmt.Fprintln(cmd.ErrOrStderr(), err)
				}
			}
			return printJSON(result)
		},
	}
	cmd.Flags().BoolVar(&checkOnly, "check", false, "Check for an available update without installing it")
	cmd.Flags().BoolVar(&force, "force", false, "Reinstall the latest release even when this version is current")
	cmd.Flags().BoolVar(&automatic, "auto", false, "Run a scheduled update check")
	_ = cmd.Flags().MarkHidden("auto")
	cmd.Flags().BoolVar(&enable, "enable-auto", false, "Enable automatic updates for this user")
	cmd.Flags().BoolVar(&disable, "disable-auto", false, "Disable automatic updates for this user")
	cmd.MarkFlagsMutuallyExclusive("check", "force", "auto", "enable-auto", "disable-auto")
	return cmd
}
