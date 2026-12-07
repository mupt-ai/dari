package cli

import (
	"context"
	"errors"
	"os"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// An agent that routes only on the setup in its own config cannot offer the
// local model beside its router, so its --local launch runs on the model
// alone, with a config of its own that names this computer's gateway.
func (s *localSession) harness(ctx context.Context, path string, l agentLaunch, gw *gatewayConfig) (agents.Command, error) {
	cmd := agents.Command{Path: path, Args: l.args, Env: os.Environ()}
	agent, ok := agentNamed(l.name)
	if !ok || agent.Local == nil {
		return cmd, errors.New("unsupported local harness")
	}
	output, input := localLimits(l.localModel, s.window)
	return agent.Local(ctx, cmd, agents.Local{
		Model:    l.startPick(),
		Endpoint: gw.url + "/v1",
		Key:      gw.key,
		Window:   s.window,
		Output:   output,
		Input:    input,
		Dir:      s.dir,
		Config:   s.config,
	})
}
