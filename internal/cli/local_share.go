package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/inference"
)

func localOptionsCommand() *cobra.Command {
	return &cobra.Command{Use: "options", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		models, err := inference.Models()
		if err != nil {
			return err
		}
		type option struct {
			Name       string  `json:"name"`
			Limit      int     `json:"limit"`
			Installed  bool    `json:"installed"`
			MinimumGB  int     `json:"minimumGB"`
			DownloadGB float64 `json:"downloadGB"`
		}
		options := []option{}
		if _, memory, ok := thisMac(); ok {
			for _, model := range models {
				// Keep models that need more memory visible for comparison (zero limit).
				setting, fits := model.For(memory)
				options = append(options, option{
					Name: model.Name, Limit: setting.ContextWindow,
					Installed: fits && localInstalled(model),
					MinimumGB: model.Settings[0].MemoryGB, DownloadGB: model.DownloadGB,
				})
			}
		}
		return json.NewEncoder(cmd.OutOrStdout()).Encode(options)
	}}
}

// The Mac app owns stdin. Closing it (including on app exit) withdraws
// the registration and releases this session's hold on the engine.
func localShareCommand() *cobra.Command {
	var window int
	var pull, pullRuntime bool
	cmd := &cobra.Command{Use: "share <model>", Hidden: true, Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		model, err := localModel(args[0])
		if err != nil {
			return err
		}
		plan, err := planLocal(model)
		if err != nil {
			return err
		}
		if window < 0 || window > plan.setting.ContextWindow {
			return fmt.Errorf("choose a context window up to %d tokens", plan.setting.ContextWindow)
		}
		ctx, cancel := signal.NotifyContext(cmd.Context(), os.Interrupt)
		defer cancel()
		go func() { _, _ = io.Copy(io.Discard, cmd.InOrStdin()); cancel() }()
		if pullRuntime {
			// Restoring the Mac switch after an update needs the new CLI's
			// runtime, not another download of weights the user removed.
			if !localInstalled(model) {
				return fmt.Errorf("%s is no longer installed; download it again to share it", model.Name)
			}
			if _, err := inferenceRuntime(ctx, cmd.Root().Version, cmd.ErrOrStderr(), true); err != nil {
				return err
			}
		} else if pull {
			if err := runInference(ctx, cmd.Root().Version, nil, cmd.ErrOrStderr(), cmd.ErrOrStderr(), "pull", model.Name); err != nil {
				return err
			}
		}
		s, ctx, err := startLocalSession(ctx, agentLaunch{localModel: model.Name, localWindow: window}, cmd.ErrOrStderr())
		if err != nil {
			return err
		}
		defer s.close()
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.offer(model.Name, true); err != nil {
			return err
		}
		fmt.Fprintln(cmd.OutOrStdout(), "ready")
		<-ctx.Done()
		return nil
	}}
	cmd.Flags().BoolVar(&pullRuntime, "pull-runtime", false, "Download only the runtime for an installed model")
	cmd.Flags().BoolVar(&pull, "pull", false, "Download missing files before sharing")
	cmd.MarkFlagsMutuallyExclusive("pull", "pull-runtime")
	cmd.Flags().IntVar(&window, "context-window", 0, "Combined input and output token budget")
	return cmd
}
