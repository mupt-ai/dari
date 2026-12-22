//go:build !darwin

package cli

import "context"

// The Windows updater already replaces the CLI and tray as one bundle.
func syncDesktop(context.Context, string) error { return nil }
