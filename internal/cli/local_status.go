package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/inference"
)

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, _ *globalFlags) {
		local := &cobra.Command{
			Use:     "local",
			Short:   "Show local inference on this Mac, and change its setup.",
			Args:    cobra.NoArgs,
			GroupID: localInferenceGroup,
			RunE: func(cmd *cobra.Command, _ []string) error {
				models, err := inference.Models()
				if err != nil {
					return err
				}
				return runLocalStatus(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout(), cmd.ErrOrStderr(), models)
			},
		}
		local.AddCommand(&cobra.Command{
			Use:   "use <model>",
			Short: "Choose the model a bare --local launches.",
			Args:  cobra.ExactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				if _, err := localModel(args[0]); err != nil {
					return err
				}
				if err := saveDefaultLocal(args[0]); err != nil {
					return err
				}
				fmt.Fprintf(cmd.OutOrStdout(), "--local now launches %s.\n", args[0])
				return nil
			},
		})
		local.AddCommand(&cobra.Command{Use: "fallback-session <model>", Hidden: true, Args: cobra.ExactArgs(1), RunE: fallbackSession})
		addLocalSubcommands(local)
		local.AddCommand(localShareCommand(), localOptionsCommand())
		root.AddCommand(local)
	})
}

// fallbackSession is how the gateway serves a `local/<model>` tier: it starts
// the engine with the context window saved in `dari local`, prints one JSON
// line saying where it listens, and holds the session until stdin closes,
// which releases the shared engine lock.
func fallbackSession(cmd *cobra.Command, args []string) error {
	model, err := localModel(args[0])
	if err != nil {
		return err
	}
	st := localSettingsStatus(model)
	if st.planErr != nil {
		return st.planErr
	}
	s, _, err := startLocalSession(cmd.Context(), agentLaunch{localModel: args[0], localWindow: st.plan.setting.ContextWindow}, cmd.ErrOrStderr())
	if err != nil {
		return err
	}
	defer s.close()
	_, input := localLimits(args[0], s.window)
	ready := struct {
		BaseURL       string   `json:"base_url"`
		ContextWindow int      `json:"context_window"`
		Input         []string `json:"input"`
	}{s.base + "/v1", s.window, input}
	if err := json.NewEncoder(cmd.OutOrStdout()).Encode(ready); err != nil {
		return err
	}
	_, err = io.Copy(io.Discard, cmd.InOrStdin())
	return err
}

// localStatus is everything the status page shows about one local model.
type localStatus struct {
	model     inference.Model
	others    bool // there are other models to switch to
	plan      localPlan
	planErr   error
	suggested inference.Setting
	chosen    bool // the setting is the user's, not this Mac's suggestion
	weights   bool // the model's weights are on this disk
	engine    bool // this CLI's engine is installed
	running   int  // context window of an engine already serving, or 0
}

func localSettingsStatus(model inference.Model) localStatus {
	st := localStatus{model: model}
	st.plan, st.planErr = planLocal(model)
	st.suggested = st.plan.setting
	if saved, ok := loadSavedLocal(model.Name); ok && st.planErr == nil {
		st.plan.setting.ContextWindow, st.plan.setting.Weights, st.chosen = saved.ContextWindow, saved.Weights, true
	}
	return st
}

func gatherLocalStatus(ctx context.Context, model inference.Model) localStatus {
	st := localSettingsStatus(model)
	st.weights = localInstalled(model)
	_, err := inferenceRuntime(ctx, cliVersion, io.Discard, false)
	st.engine = err == nil
	_, st.running, _, _ = runningEngine(ctx, localPort(), model.Name)
	return st
}

// localPort is where a shared local engine listens.
func localPort() string {
	if p := os.Getenv("DARI_INFERENCE_PORT"); p != "" {
		return p
	}
	return "8081"
}

func localStatusLines(st localStatus) []string {
	name := path.Base(st.model.Repository)
	if st.others {
		name = ansiGray + "‹ " + ansiReset + name + ansiGray + " ›" + ansiReset
	}
	lines := []string{agentPromptLine("Local Inference"), ""}
	spec := func(label, value string) string {
		return ansiGray + fmt.Sprintf("%-12s", label) + ansiReset + value
	}
	if st.planErr != nil {
		return append(append(lines, agentBox([]string{spec("Model", name)}, 0, ansiGray)...), "", "  "+ansiCoral+st.planErr.Error()+ansiReset)
	}
	ready := ansiBold + "Ready" + ansiReset
	switch {
	case !st.weights:
		ready = ansiCoral + "Not Downloaded" + ansiReset
	case !st.engine:
		ready = ansiCoral + "Engine Needs Installing" + ansiReset
	}
	running := ansiGray + "Not Running · Starts With Your Next Launch" + ansiReset
	if st.running > 0 {
		running = fmt.Sprintf("Running · %dK Tokens", st.running/1024)
		if st.running != st.plan.setting.ContextWindow {
			running += ansiGray + " · Restart To Use Your New Setting" + ansiReset
		}
	}
	origin := "Suggested"
	if st.chosen {
		origin = "Your Choice"
	}
	lines = append(lines, agentBox([]string{
		spec("This Mac", strings.TrimPrefix(st.plan.chip, "Apple ")+" · "+fmt.Sprint(st.plan.memory>>30)+" GB"),
		spec("Model", fmt.Sprintf("%s · %.1f GB Download", name, st.model.DownloadGB)),
		spec("Status", ready),
		spec("Engine", running),
		spec("Context", windowName(st.plan.setting.ContextWindow)+ansiGray+" · "+origin+ansiReset),
		spec("Weights", weightsLabel(st.plan.setting.Weights)+ansiGray+" · "+origin+ansiReset),
	}, 0, ansiGray)...)
	if st.suggested.Warning != "" {
		lines = append(lines, "", "  "+ansiCoral+st.suggested.Warning+ansiReset)
	}
	return lines
}

func localStatusHint(st localStatus) string {
	var hints []string
	if st.planErr == nil {
		hints = []string{"s settings"}
		if !st.weights || !st.engine {
			hints = append([]string{"enter download"}, hints...)
		}
	}
	if st.others {
		hints = append([]string{"←→ model"}, hints...)
	}
	return agentHintLine(append(hints, "esc close")...)
}

// runLocalStatus shows the status page of the model a bare --local launches
// and lets the user pick another, change its setup or finish the download, as
// often as they like. Without a terminal it prints the page once.
func runLocalStatus(ctx context.Context, in io.Reader, out, stderr io.Writer, models []inference.Model) error {
	at := 0
	for i, m := range models {
		if m.Name == defaultLocalModel() {
			at = i
		}
	}
	gather := func() localStatus {
		st := gatherLocalStatus(ctx, models[at])
		st.others = len(models) > 1
		return st
	}
	if !agentInputIsTerminal(in) || !agentInputIsTerminal(stderr) {
		for _, l := range localStatusLines(gather()) {
			fmt.Fprintln(out, stripAgentANSI(l))
		}
		return nil
	}
	for {
		st := gather()
		model := st.model
		session, err := startAgentTUISession(in, stderr)
		if err != nil {
			return err
		}
		session.render(withHint(localStatusLines(st), localStatusHint(st)))
		key := ""
		buf := make([]byte, 256)
		for key == "" {
			n, err := session.file.Read(buf)
			for _, k := range parseAgentPickerKeys(buf[:n]) {
				switch k {
				case "h":
					k = "left"
				case "l":
					k = "right"
				}
				if k == "s" || k == "enter" || k == "left" || k == "right" || k == "esc" || k == "quit" {
					key = k
					break
				}
			}
			if err != nil && key == "" {
				session.Close()
				return err
			}
		}
		session.Close()
		switch key {
		case "left", "right":
			step := 1
			if key == "left" {
				step = len(models) - 1
			}
			at = (at + step) % len(models)
			if err := saveDefaultLocal(models[at].Name); err != nil {
				return err
			}
		case "s":
			if st.planErr != nil {
				continue
			}
			plan, err := chooseLocalSettings(in, stderr, model, st.plan, st.suggested)
			if err == errAgentChoiceCanceled {
				continue
			}
			if err != nil {
				return err
			}
			if err := saveLocal(model.Name, plan.setting.ContextWindow, plan.setting.Weights); err != nil {
				return err
			}
		case "enter":
			if st.planErr != nil || (st.weights && st.engine) {
				continue
			}
			if err := pullLocalModel(ctx, in, stderr, model, st.plan); err != nil && err != errAgentChoiceCanceled {
				return err
			}
		default:
			return nil
		}
	}
}
