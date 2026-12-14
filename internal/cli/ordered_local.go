package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/inference"
)

// Ask the pinned engine once for the whole picker. A snapshot directory alone
// can contain just tokenizer metadata. A nil map means there's no engine yet.
func fallbackInventory(ctx context.Context, out io.Writer) (map[string]bool, error) {
	var table strings.Builder
	err := runInference(ctx, cliVersion, nil, &table, out, "list")
	if errors.Is(err, errNoInferenceRuntime) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("check local models: %w", err)
	}
	ready := map[string]bool{}
	for line := range strings.SplitSeq(table.String(), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[1] == "installed" {
			ready[fields[0]] = true
		}
		if len(fields) == 3 && fields[1] == "not" && fields[2] == "installed" {
			ready[fields[0]] = false
		}
	}
	return ready, nil
}

func fallbackStatus(model inference.Model, ready map[string]bool) string {
	if ready == nil {
		return missingRuntimeStatus(model)
	}
	if ready[model.Name] {
		return "ready"
	}
	return fmt.Sprintf("not installed · %.1f GB", model.DownloadGB)
}

func setupFallback(ctx context.Context, in io.Reader, out io.Writer, agent agents.Agent, name string, previous *orderedLocal) (*orderedLocal, error) {
	interactive := agentInputIsTerminal(in) && agentInputIsTerminal(out)
	pick := interactive && name == ""
	if name == "" {
		name = defaultLocalModel()
		if previous != nil {
			name = previous.Model
		}
	}
	models, err := inference.Models()
	if err != nil {
		return nil, err
	}
	// Put the existing selection under the cursor without changing --local.
	if i := slices.IndexFunc(models, func(m inference.Model) bool { return m.Name == name }); i > 0 {
		models[0], models[i] = models[i], models[0]
	}
	var choices []agentChoiceOption
	var candidates []localStatus
	var unavailable []string
	for _, m := range models {
		if !pick && m.Name != name {
			continue
		}
		st := localSettingsStatus(m)
		if st.planErr == nil && st.plan.setting.ContextWindow < agent.LocalContextWindow {
			st.planErr = fmt.Errorf("%s needs %d tokens; increase the local context in `dari local`", agent.Label, agent.LocalContextWindow)
		}
		if st.planErr != nil {
			if !pick {
				return nil, st.planErr
			}
			unavailable = append(unavailable, st.planErr.Error())
			continue
		}
		candidates = append(candidates, st)
	}
	if len(candidates) == 0 {
		if len(unavailable) > 0 {
			return nil, errors.New(strings.Join(unavailable, "\n"))
		}
		return nil, fmt.Errorf("unknown local model: %s", name)
	}
	ready, err := fallbackInventory(ctx, out)
	if err != nil {
		return nil, err
	}
	for _, st := range candidates {
		if _, ok := ready[st.model.Name]; ready != nil && !ok {
			return nil, fmt.Errorf("engine did not report installation status for %s", st.model.Name)
		}
		choices = append(choices, agentChoiceOption{label: st.model.Name, note: fallbackStatus(st.model, ready), description: windowName(st.plan.setting.ContextWindow) + " · " + strings.Join(st.model.Input, " + ")})
	}
	index := 0
	if pick {
		index, err = runAgentRootChoiceTUI(in, out, "Choose a Local Fallback", append([]string{"Used only after the ranked subscriptions run out."}, unavailable...), choices)
		if err != nil {
			return nil, err
		}
	}
	st := candidates[index]
	model := st.model
	if !ready[model.Name] {
		reason := fallbackStatus(model, ready)
		if !interactive {
			return nil, fmt.Errorf("%s: %s; run `dari local pull %s` first", model.Name, reason, model.Name)
		}
		details := []string{model.Name + ": " + reason, fmt.Sprintf("Reuses cached files. Full model download: %.1f GB.", model.DownloadGB)}
		if st.plan.setting.Warning != "" {
			details = append(details, st.plan.setting.Warning)
		}
		confirm, err := runAgentRootChoiceTUI(in, out, "Prepare Local Fallback?", details, []agentChoiceOption{{label: "Install Missing Files", note: "dari local pull " + model.Name}, {label: "Cancel"}})
		if err != nil {
			return nil, err
		}
		if confirm != 0 {
			return nil, errAgentChoiceCanceled
		}
		if err := pullLocalModel(ctx, in, out, model, st.plan); err != nil {
			return nil, err
		}
		ready, err = fallbackInventory(ctx, out)
		if err != nil {
			return nil, err
		}
		if !ready[model.Name] {
			return nil, fmt.Errorf("could not verify %s after download", model.Name)
		}
	}
	return &orderedLocal{model.Name, st.plan.setting.ContextWindow, slices.Contains(model.Input, "image")}, nil
}
