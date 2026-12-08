package cli

import (
	"context"
	"errors"
	"io"

	"github.com/mupt-ai/dari/internal/inference"
)

// defaultLocalModel is what a bare --local launches: the model chosen in
// `dari local`, or the first the engine ships by name. Another is named after
// --local.
func defaultLocalModel() string {
	if saved := savedDefaultLocal(); isLocalModel(saved) {
		return saved
	}
	names, err := inference.ModelNames()
	if err != nil || len(names) == 0 {
		return ""
	}
	return names[0]
}

func isLocalModel(name string) bool {
	names, _ := inference.ModelNames()
	for _, n := range names {
		if n == name {
			return true
		}
	}
	return false
}

// prepareLocal is a first local launch's setup: show this Mac and what Dari
// suggests for it, let the user change it, and download the model. Launches
// after that, and launches without a terminal, go straight to the engine.
func prepareLocal(ctx context.Context, l *agentLaunch, in io.Reader, stderr io.Writer) error {
	if !agentInputIsTerminal(in) || !agentInputIsTerminal(stderr) {
		return nil
	}
	model, err := localModel(l.localModel)
	if err != nil {
		return err
	}
	_, missing := inferenceRuntime(ctx, cliVersion, io.Discard, false)
	engineMissing := errors.Is(missing, errNoInferenceRuntime)
	if localInstalled(model) && !engineMissing {
		return nil
	}
	plan, err := planLocal(model)
	if err != nil {
		return err
	}
	// After an upgrade the weights are cached but the matching engine is not:
	// install it with the same screen, without asking about settings again.
	if localInstalled(model) {
		return pullLocalModel(ctx, in, stderr, model, plan)
	}
	suggested, current := plan.setting, plan
	if saved, ok := loadSavedLocal(model.Name); ok {
		current.setting.ContextWindow, current.setting.Weights = saved.ContextWindow, saved.Weights
	}
	if plan, err = chooseLocalSettings(in, stderr, model, current, suggested); err != nil {
		return err
	}
	l.localWindow, l.localWeights = plan.setting.ContextWindow, plan.setting.Weights
	if err := saveLocal(model.Name, l.localWindow, l.localWeights); err != nil {
		return err
	}
	return pullLocalModel(ctx, in, stderr, model, plan)
}
