package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/inference"
	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/selfupdate"
)

// The standalone engine owns the model catalog, weights, and protocol. The Go
// CLI manages the matching runtime and never uses a hosted router or Ollama.
func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, _ *globalFlags) {
		run := &cobra.Command{Use: "run <model>", Short: "Start the local API for an installed model.", Args: cobra.ExactArgs(1), GroupID: localInferenceGroup}
		port := run.Flags().Int("port", 8081, "Local Dari HTTP port")
		window := run.Flags().Int("context-window", 0, "Combined input and output token budget (default: $DARI_CONTEXT_LENGTH or chosen for this Mac)")
		snapshot := run.Flags().String("snapshot", "", "Use an existing local checkpoint")
		run.RunE = func(cmd *cobra.Command, args []string) error {
			argv := []string{"run", args[0], "--port", strconv.Itoa(*port)}
			// What `dari local` saved, unless this run or the environment says otherwise.
			saved, _ := loadSavedLocal(args[0])
			if cmd.Flags().Changed("context-window") {
				argv = append(argv, "--context-window", strconv.Itoa(*window))
			} else if saved.ContextWindow > 0 && os.Getenv("DARI_CONTEXT_LENGTH") == "" {
				argv = append(argv, "--context-window", strconv.Itoa(saved.ContextWindow))
			}
			if saved.Weights != "" && os.Getenv("DARI_INFERENCE_WEIGHTS") == "" {
				argv = append(argv, "--weights", saved.Weights)
			}
			if *snapshot != "" {
				argv = append(argv, "--snapshot", *snapshot)
			}
			return inferenceExec(cmd, argv...)
		}
		root.AddCommand(run)
		for _, spec := range []struct {
			use, description string
			args             cobra.PositionalArgs
		}{
			{"pull <model>", "Explicitly download a supported model for Dari.", cobra.ExactArgs(1)},
			{"list", "List the supported models and whether each is installed.", cobra.NoArgs},
			{"show <model>", "Show the local engine, checkpoint and model context limit.", cobra.ExactArgs(1)},
		} {
			root.AddCommand(&cobra.Command{Use: spec.use, Short: spec.description, Args: spec.args, GroupID: localInferenceGroup, RunE: func(cmd *cobra.Command, args []string) error {
				err := inferenceExec(cmd, append([]string{cmd.Name()}, args...)...)
				if cmd.Name() == "list" && errors.Is(err, errNoInferenceRuntime) {
					return listUninstalledModels(cmd.OutOrStdout())
				}
				return err
			}})
		}
	})
}

var errNoInferenceRuntime = errors.New("inference runtime is not installed")

// Before the first pull there is no engine to ask, but the models it supports
// ship with this CLI. The table is the engine's own (`dari-inference list`).
func listUninstalledModels(out io.Writer) error {
	names, err := inference.ModelNames()
	if err != nil {
		return err
	}
	width := len("NAME")
	for _, name := range names {
		width = max(width, len(name))
	}
	fmt.Fprintf(out, "%-*s  STATUS\n", width, "NAME")
	for _, name := range names {
		fmt.Fprintf(out, "%-*s  not installed\n", width, name)
	}
	return nil
}

func inferenceExec(cmd *cobra.Command, args ...string) error {
	return runInference(cmd.Context(), cmd.Root().Version, cmd.InOrStdin(), cmd.OutOrStdout(), cmd.ErrOrStderr(), args...)
}

func runInference(ctx context.Context, version string, stdin io.Reader, stdout, stderr io.Writer, args ...string) error {
	engine, err := inferenceRuntime(ctx, version, stderr, args[0] == "pull")
	if err != nil {
		return err
	}
	child := exec.CommandContext(ctx, engine, args...)
	// A foreground server owns the CLI PID, so a supervisor stopping `dari`
	// also releases the listener and model memory. The engine launcher execs Python.
	if agents.CanReplaceProcess && args[0] == "run" {
		if child.Err != nil {
			return child.Err
		}
		if err := agents.ReplaceProcess(child.Path, child.Args, os.Environ()); err != nil {
			return &os.PathError{Op: "exec", Path: child.Path, Err: err}
		}
		return nil
	}
	child.Stdin, child.Stdout, child.Stderr = stdin, stdout, stderr
	if err := child.Run(); err != nil {
		return err
	}
	if args[0] == "pull" {
		return installInferenceBridge(ctx, version)
	}
	return nil
}

// A released CLI uses its matching engine, not whichever Python executable
// happens to be on PATH. Only pull may bootstrap it or fetch weights.
func inferenceRuntime(ctx context.Context, version string, stderr io.Writer, install bool) (string, error) {
	if source := os.Getenv("DARI_INFERENCE_SOURCE"); source != "" {
		return filepath.Abs(filepath.Join(source, "dari-inference"))
	}
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		return "", errors.New("local inference requires an Apple Silicon Mac")
	}

	if !selfupdate.IsReleaseVersion(version) {
		return "", errors.New("development build: set DARI_INFERENCE_SOURCE to the inference directory in your Dari checkout")
	}
	tag := "v" + strings.TrimPrefix(version, "v")
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	root := filepath.Join(home, ".local", "share", "dari", "inference", tag)
	engine := filepath.Join(root, "bin", "dari-inference")
	if _, err := exec.LookPath(engine); err == nil {
		return engine, nil
	}
	if !install {
		return "", fmt.Errorf("%w for %s; run `dari pull <model>` first", errNoInferenceRuntime, tag)
	}
	uv, err := exec.LookPath("uv")
	if err != nil {
		return "", errors.New("install uv first (brew install uv), then retry dari pull")
	}
	source := "git+https://github.com/mupt-ai/dari.git@" + tag + "#subdirectory=inference"
	setup := exec.CommandContext(ctx, uv, "tool", "install", "--python", "3.12", source)
	setup.Env = append(os.Environ(), "UV_TOOL_DIR="+filepath.Join(root, "tools"), "UV_TOOL_BIN_DIR="+filepath.Dir(engine))
	setup.Stdout, setup.Stderr = stderr, stderr
	if err := setup.Run(); err != nil {
		return "", fmt.Errorf("install inference runtime for %s: %w", tag, err)
	}
	return engine, nil
}
