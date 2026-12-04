//go:build !darwin

package gateway

// InstallLoginItem starts the gateway at login on macOS only so far;
// elsewhere a launch or `dari gateway start` starts it.
func InstallLoginItem(string) (bool, error) { return false, nil }

// RemoveLoginItem has nothing to remove off macOS.
func RemoveLoginItem() (bool, error) { return false, nil }

// LoadLoginItem has nothing to start off macOS.
func LoadLoginItem() error { return nil }
