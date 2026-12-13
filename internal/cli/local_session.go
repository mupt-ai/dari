package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/gateway"
)

// A session owns its private directory and the children only it uses. A
// model's engine, which sessions share, or an SSH forward never enters stops.
type localSession struct {
	dir   string
	stops []func()
	// base is the engine's address, and window its context window in tokens.
	base   string
	window int
}

func (s *localSession) close() {
	for i := len(s.stops) - 1; i >= 0; i-- {
		s.stops[i]()
	}
	s.stops = nil
	os.RemoveAll(s.dir)
}
func (s *localSession) config(name string, data any) (string, error) {
	b, err := json.Marshal(data)
	if err != nil {
		return "", err
	}
	path := filepath.Join(s.dir, name)
	return path, os.WriteFile(path, b, 0600)
}

// Services publish their port once they answer. The engine answers while its
// weights still load, so the agent opens at once. Once ready it stops itself
// after its model's last session, never with this one; until then no other
// session has it, so a start that fails stops it.
func (s *localSession) start(ctx context.Context, cmd *exec.Cmd, stderr io.Writer) (_ string, err error) {
	port, err := os.CreateTemp(s.dir, "port-*")
	if err != nil {
		return "", err
	}
	port.Close()
	ready := port.Name()
	cmd.Env = agents.WithEnvironment(cmd.Env, map[string]string{"DARI_SESSION_PORT_FILE": ready})
	// Keep request logs out of the foreground harness TUI. Only surface a
	// bounded diagnostic if startup fails.
	log, err := os.CreateTemp(s.dir, "startup-*.log")
	if err != nil {
		return "", err
	}
	defer log.Close()
	cmd.Stdout, cmd.Stderr = log, log
	stop, err := agents.StartIsolatedProcess(cmd)
	if err != nil {
		return "", err
	}
	done := make(chan struct{})
	var exit error
	go func() { exit = cmd.Wait(); close(done) }()
	defer func() {
		if err != nil {
			stop()
			<-done
		}
	}()
	ticker := time.NewTicker(80 * time.Millisecond)
	defer ticker.Stop()
	timeout := time.NewTimer(3 * time.Minute)
	defer timeout.Stop()
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-timeout.C:
			return "", errStartTimeout
		case <-done:
			if end, err := log.Seek(0, io.SeekEnd); err == nil {
				_, _ = log.Seek(max(0, end-4096), io.SeekStart)
				_, _ = io.CopyN(stderr, log, min(end, 4096))
			}
			return "", fmt.Errorf("%s exited before ready: %v", filepath.Base(cmd.Path), exit)
		case <-ticker.C:
			raw, err := os.ReadFile(ready)
			if err == nil {
				p, err := strconv.Atoi(string(raw))
				if err == nil && p > 0 && p <= 65535 {
					return fmt.Sprintf("http://127.0.0.1:%d", p), nil
				}
			}
		}
	}
}
func localWindow(ctx context.Context, base, model string) (int, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", base+"/v1/models", nil)
	if err != nil {
		return 0, err
	}
	client := http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	var list struct {
		Data []struct {
			ID     string
			Window int `json:"context_window"`
		}
	}
	if resp.StatusCode != 200 {
		return 0, fmt.Errorf("local model discovery: %s", resp.Status)
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 65536)).Decode(&list); err != nil {
		return 0, err
	}
	if len(list.Data) != 1 || list.Data[0].Window <= 0 {
		return 0, errors.New("listener did not advertise a local model and context window")
	}
	if list.Data[0].ID != model {
		return 0, errDifferentModel
	}
	return list.Data[0].Window, nil
}

var (
	errDifferentModel = errors.New("different local model")
	errStartTimeout   = errors.New("timed out waiting for local service")
)

// localSessions is the file every session of a model holds shared while it
// runs; the model's engine exits once none does. Beside it, `.port` names
// where the engine listens when another model has the shared port, and the
// engine's process, so a file the engine outlived is never trusted.
func localSessions(model string) string {
	return filepath.Join(os.TempDir(), "dari-engine-"+strings.ReplaceAll(model, "/", "_")+".lock")
}

// runningEngine finds the engine serving model on this computer: on the
// shared port, or on the one its `.port` file names. portFree says no one
// listens on the shared port. Only a listener that refuses or serves another
// model is no engine of this one: any other failure is an error, never a
// reason to load the weights a second time.
func runningEngine(ctx context.Context, port, model string) (base string, window int, portFree bool, err error) {
	shared := "http://127.0.0.1:" + port
	window, sharedErr := localWindow(ctx, shared, model)
	if sharedErr == nil {
		return shared, window, false, nil
	}
	portFree = errors.Is(sharedErr, syscall.ECONNREFUSED)
	if p := enginePort(model); p > 0 {
		other := "http://127.0.0.1:" + strconv.Itoa(p)
		window, err = localWindow(ctx, other, model)
		if err == nil {
			return other, window, portFree, nil
		}
		if !errors.Is(err, syscall.ECONNREFUSED) && !errors.Is(err, errDifferentModel) {
			return "", 0, false, fmt.Errorf("check local listener %s: %w", other, err)
		}
	}
	if !portFree && !errors.Is(sharedErr, errDifferentModel) {
		return "", 0, false, fmt.Errorf("check local listener %s: %w", shared, sharedErr)
	}
	return "", 0, portFree, nil
}

// enginePort is the port in the model's port file while the engine that
// wrote it still runs, or 0.
func enginePort(model string) int {
	raw, err := os.ReadFile(localSessions(model) + ".port")
	if err != nil {
		return 0
	}
	var port, pid int
	if n, _ := fmt.Sscan(string(raw), &port, &pid); n != 2 || port < 1 || port > 65535 || pid < 1 {
		return 0
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return 0
	}
	if err := process.Signal(syscall.Signal(0)); err != nil && !errors.Is(err, syscall.EPERM) {
		return 0
	}
	return port
}

func (s *localSession) engine(ctx context.Context, l agentLaunch, stderr io.Writer) (string, int, error) {
	model := l.localModel
	port := localPort()
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p > 65535 {
		return "", 0, errors.New("invalid DARI_INFERENCE_PORT")
	}
	port = strconv.Itoa(p)
	// A computer runs one engine per model, so its weights load once and
	// its requests share one queue. Each session holds the model's file
	// shared while it runs; the engine exits once no session holds it.
	sessions := localSessions(model)
	held, err := lockFile(sessions, false)
	if err != nil {
		return "", 0, err
	}
	s.stops = append(s.stops, func() { held.Close() })
	// One session at a time, of any model, looks for an engine and starts
	// it, so two models never both take the free shared port.
	starting, err := lockFile(filepath.Join(os.TempDir(), "dari-engine-"+port+".start"), true)
	if err != nil {
		return "", 0, err
	}
	defer starting.Close()
	base, window, portFree, err := runningEngine(ctx, port, model)
	if err != nil || base != "" {
		return base, window, err
	}
	runtime, err := inferenceRuntime(ctx, cliVersion, stderr, false)
	if err != nil {
		return "", 0, fmt.Errorf("%v; to install: `dari local pull %s`", err, model)
	}
	// The first engine takes the shared port; another model's takes a free
	// one and names it in its port file. Either outlives this session while
	// others use it.
	listen := "0"
	if portFree {
		listen = port
	}
	child := exec.CommandContext(context.WithoutCancel(ctx), runtime, "run", model, "--port", listen)
	env := map[string]string{"HF_HUB_OFFLINE": "1", "DARI_ENGINE_SESSIONS": sessions}
	child.Env = agents.WithEnvironment(os.Environ(), env)
	// The engine itself rejects a model it does not ship.
	var plan localPlan
	if spec, err := localModel(model); err == nil {
		if plan, err = planLocal(spec); err != nil {
			return "", 0, err
		}
	}
	saved, _ := loadSavedLocal(model)
	// This Mac's setting, unless the user set one; an agent that needs a
	// larger window than the setting gets it.
	if os.Getenv("DARI_CONTEXT_LENGTH") == "" && plan.setting.ContextWindow > 0 {
		window := plan.setting.ContextWindow
		if saved.ContextWindow > 0 {
			window = saved.ContextWindow
		}
		if l.localWindow > 0 {
			window = l.localWindow
		}
		if agent, _ := agentNamed(l.name); agent.LocalContextWindow > window {
			// A Mac the model barely fits has no memory for a larger window.
			if plan.setting.Warning != "" {
				return "", 0, fmt.Errorf("%s needs a context window of %d tokens, more than this Mac's %d GB of memory holds", agent.Label, agent.LocalContextWindow, plan.memory>>30)
			}
			window = agent.LocalContextWindow
		}
		child.Args = append(child.Args, "--context-window", strconv.Itoa(window))
	}
	if weights := cmp.Or(l.localWeights, saved.Weights, plan.setting.Weights); os.Getenv("DARI_INFERENCE_WEIGHTS") == "" && weights != "" {
		child.Args = append(child.Args, "--weights", weights)
	}
	if plan.setting.Warning != "" {
		fmt.Fprintln(stderr, plan.setting.Warning)
	}
	base, err = s.start(ctx, child, stderr)
	// Cancelling startup or a slow load says nothing about missing weights.
	if errors.Is(err, context.Canceled) || errors.Is(err, errStartTimeout) {
		return "", 0, err
	}
	if err != nil {
		return "", 0, fmt.Errorf("%w; if the model is missing run `dari local pull %s`", err, model)
	}
	if !portFree {
		named := strings.TrimPrefix(base, "http://127.0.0.1:") + " " + strconv.Itoa(child.Process.Pid)
		if err := os.WriteFile(sessions+".port", []byte(named), 0600); err != nil {
			return "", 0, err
		}
	}
	window, err = localWindow(ctx, base, model)
	return base, window, err
}

// startLocalSession starts the engine the launch's model needs. Until it
// returns, Ctrl-C cancels startup. The returned context ends with the session.
func startLocalSession(ctx context.Context, l agentLaunch, stderr io.Writer) (*localSession, context.Context, error) {
	dir, err := os.MkdirTemp("", "dari-local-")
	if err != nil {
		return nil, nil, err
	}
	s := &localSession{dir: dir}
	// Keep the child context alive on handoff: the engine belongs to it.
	ctx, cancel := context.WithCancel(ctx)
	s.stops = append(s.stops, cancel)
	interrupts := make(chan os.Signal, 1)
	signal.Notify(interrupts, os.Interrupt)
	interruptHandled := make(chan struct{})
	go func() {
		defer close(interruptHandled)
		if _, interrupted := <-interrupts; interrupted {
			cancel()
		}
	}()
	s.base, s.window, err = s.engine(ctx, l, stderr)
	signal.Stop(interrupts)
	close(interrupts)
	<-interruptHandled
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		s.close()
		return nil, nil, err
	}
	return s, ctx, nil
}

// localThinkingLevels is every level the engine's template takes: a client's
// own choice reaches it, and a client that names none gets the engine's default.
var localThinkingLevels = []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}

// localLimits is the most the model writes in one response, and what it reads.
func localLimits(model string, window int) (int, []string) {
	input := []string{"text"}
	if spec, err := localModel(model); err == nil && len(spec.Input) > 0 {
		input = spec.Input
	}
	return max(1, min(8192, window/4)), input
}

// offer lists the session's model in this computer's gateway, beside its
// router's own, until the session ends.
func (s *localSession) offer(model string, share bool) error {
	output, input := localLimits(model, s.window)
	remove, err := gateway.RegisterLocalModel(gateway.LocalModel{
		ID: "local/" + model, BaseURL: s.base + "/v1", ContextWindow: s.window, MaxOutputTokens: output,
		Input: input, Thinking: localThinkingLevels, Share: share,
	})
	if err != nil {
		return err
	}
	s.stops = append(s.stops, remove)
	return nil
}

// runLocalHarness runs an agent that routes only on the setup in its own
// config on the local model alone, served by this computer's gateway.
func runLocalHarness(ctx context.Context, path string, l agentLaunch, in io.Reader, out, stderr io.Writer) int {
	// Checked before the engine starts, which can mean a download.
	if self, err := selfHostedGateway(); err != nil || self {
		fmt.Fprintln(stderr, cmp.Or(err, errors.New("--local runs through this computer's gateway, and DARI_GATEWAY_URL routes through another; unset it")))
		return 1
	}
	s, ctx, err := startLocalSession(ctx, l, stderr)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer s.close()
	if err := s.offer(l.localModel, false); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	// Unconnected unless the user is signed in: the model needs no account.
	gw, err := computerGateway(ctx, in, stderr)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	cmd, err := s.harness(ctx, path, l, gw)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if cmd.Cleanup != nil {
		defer cmd.Cleanup()
	}
	cmd.Cleanup = s.close // prevent exec replacement: retain session ownership
	fmt.Fprintf(stderr, "%s is using local %s (%d tokens).\n", l.name, l.localModel, s.window)
	return executeAgentCommand(ctx, l.name, cmd, in, out, stderr)
}
