package cli

import (
	"context"
	"fmt"
	"os"
	"runtime"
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
				updated, err := gateway.AutoUpdate(ctx, gf.version, gateway.Hosted{URL: routingBaseURL, Key: userRoutingKey()})
				if err != nil {
					return err
				}
				return printJSON(map[string]bool{"updated": updated})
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

			if runtime.GOOS == "windows" {
				return fmt.Errorf("Dari for Windows updates the tray and CLI together. Open Dari.exe or download the bundle from https://dari.dev/download/windows")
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
