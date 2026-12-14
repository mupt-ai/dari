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

	"github.com/mupt-ai/dari/internal/cli/agents"
	"github.com/mupt-ai/dari/internal/inference"
	"github.com/mupt-ai/dari/internal/selfupdate"
)

// The standalone engine owns the model catalog, weights, and protocol. The Go
// CLI manages the matching runtime and never uses a hosted router or Ollama.
func addLocalSubcommands(local *cobra.Command) {
	run := &cobra.Command{Use: "run <model>", Short: "Start the local API for an installed model.", Args: cobra.ExactArgs(1)}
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
	local.AddCommand(run)
	for _, spec := range []struct {
		use, description string
		args             cobra.PositionalArgs
	}{
		{"pull <model>", "Explicitly download a supported model for Dari.", cobra.ExactArgs(1)},
		{"list", "List the supported models and whether each is installed.", cobra.NoArgs},
		{"show <model>", "Show the local engine, checkpoint and model context limit.", cobra.ExactArgs(1)},
	} {
		local.AddCommand(&cobra.Command{Use: spec.use, Short: spec.description, Args: spec.args, RunE: func(cmd *cobra.Command, args []string) error {
			err := inferenceExec(cmd, append([]string{cmd.Name()}, args...)...)
			if cmd.Name() == "list" && errors.Is(err, errNoInferenceRuntime) {
				return listWithoutRuntime(cmd.OutOrStdout())
			}
			return err
		}})
	}
}

var errNoInferenceRuntime = errors.New("inference runtime is not installed")

func missingRuntimeStatus(m inference.Model) string {
	if localInstalled(m) {
		return "cache found; matching runtime required to verify weights"
	}
	return "model and runtime not installed"
}

func listWithoutRuntime(out io.Writer) error {
	models, err := inference.Models()
	if err != nil {
		return err
	}
	width := len("NAME")
	for _, m := range models {
		width = max(width, len(m.Name))
	}
	fmt.Fprintf(out, "%-*s  STATUS\n", width, "NAME")
	for _, m := range models {
		fmt.Fprintf(out, "%-*s  %s\n", width, m.Name, missingRuntimeStatus(m))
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
	return child.Run()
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
		return "", errors.New("development build: set DARI_INFERENCE_SOURCE to a dari-inference checkout")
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
		return "", fmt.Errorf("%w for %s; run `dari local pull <model>` first", errNoInferenceRuntime, tag)
	}
	uv, err := exec.LookPath("uv")
	if err != nil {
		// Keep a private copy across engine releases. Never change the user's PATH.
		const uvVersion = "0.13.15"
		const digest = "fd5de59c5e2bb987ee79ecfc4176973a0ad0befa8a8833e2dbf09a17678a6c21"
		const url = "https://github.com/astral-sh/uv/releases/download/" + uvVersion + "/uv-aarch64-apple-darwin.tar.gz"
		uv = filepath.Join(filepath.Dir(root), "uv", uvVersion, "uv")
		if _, err := exec.LookPath(uv); err != nil {
			fmt.Fprintln(stderr, "Setting up local inference…")
			if err := selfupdate.NewClient(version).InstallPinned(ctx, url, digest, uv); err != nil {
				return "", fmt.Errorf("download local inference installer: %w", err)
			}
		}
	}
	source := "https://github.com/mupt-ai/dari-inference/archive/refs/tags/" + tag + ".tar.gz"
	// Use the same mlx-lm commit as dari-inference/pyproject.toml without invoking
	// Apple's Git shim (which prompts for developer tools). Archives lack SCM metadata.
	const mlxLM = "mlx-lm @ https://github.com/ml-explore/mlx-lm/archive/e2b5bbd3bd9d186dea895e60802aa765e70b9d93.tar.gz"
	setup := exec.CommandContext(ctx, uv, "tool", "install", "--quiet", "--python", "3.12", "--overrides", "-", source)
	setup.Stdin = strings.NewReader(mlxLM + "\n")
	setup.Env = append(os.Environ(), "UV_TOOL_DIR="+filepath.Join(root, "tools"), "UV_TOOL_BIN_DIR="+filepath.Dir(engine),
		"SETUPTOOLS_SCM_PRETEND_VERSION_FOR_MLX_LM=0.32.2.post28+ge2b5bbd3")
	setup.Stdout, setup.Stderr = stderr, stderr
	if err := setup.Run(); err != nil {
		return "", fmt.Errorf("install inference runtime for %s: %w", tag, err)
	}
	return engine, nil
}
