package cli

import (
	"context"
	"io"

	"github.com/mupt-ai/dari/inference"
)

// defaultLocalModel is what a bare --local launches: the first model the engine
// ships. Naming it is optional while there is only one.
func defaultLocalModel() string {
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
	if err != nil || localInstalled(model) {
		return err
	}
	plan, err := planLocal(model)
	if err != nil {
		return err
	}
	if plan, err = chooseLocalSettings(in, stderr, model, plan); err != nil {
		return err
	}
	l.localWindow, l.localWeights = plan.setting.ContextWindow, plan.setting.Weights
	return pullLocalModel(ctx, in, stderr, model, plan)
}
