package cli

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/state"
)

// Another program on this computer gets a gateway that is running, its key,
// and the identity hosted Dari knows it by, the same each time.
func TestGatewayInfo(t *testing.T) {
	setGatewayEnv(t, "")
	real, starts := launchGateway, 0
	t.Cleanup(func() { launchGateway = real })
	launchGateway = func(_ context.Context, hostedKey string, _ io.Writer) (*gatewayConfig, error) {
		starts++
		return computerGatewayConfig()
	}
	read := func() gatewayInfo {
		cmd := newRootCmd("test")
		var out strings.Builder
		cmd.SetOut(&out)
		cmd.SetErr(io.Discard)
		cmd.SetArgs([]string{"gateway", "info"})
		if err := cmd.Execute(); err != nil {
			t.Fatal(err)
		}
		var info gatewayInfo
		if err := json.Unmarshal([]byte(out.String()), &info); err != nil {
			t.Fatalf("%v: %s", err, out.String())
		}
		return info
	}
	info := read()
	saved, _, err := gateway.Load()
	if err != nil || starts != 1 || info.URL != gateway.LocalURL() || info.Key == "" || info.Key != saved.LocalKey ||
		!strings.HasPrefix(info.ID, "gw_") || info.ID != saved.GatewayID || info.Hosted != nil {
		t.Fatalf("info = %+v, saved %+v, %d starts, %v", info, saved, starts, err)
	}
	if again := read(); again != info {
		t.Fatalf("info changed: %+v, then %+v", info, again)
	}
	t.Setenv(gatewayURLEnv, "https://gateway.example")
	cmd := newRootCmd("test")
	cmd.SetArgs([]string{"gateway", "info"})
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	if err := cmd.Execute(); err == nil {
		t.Fatal("a gateway run elsewhere was offered as this computer's")
	}
}

func TestComputerStatusIdentifiesCLISessionButNotKeyOverride(t *testing.T) {
	setGatewayEnv(t, "")
	if err := state.Save(&state.CliState{SupabaseSession: &state.SupabaseSession{Email: "demo@example.com"}}); err != nil {
		t.Fatal(err)
	}
	status, err := readComputerStatus(context.Background())
	if err != nil || !status.SignedIn || status.UserEmail != "demo@example.com" {
		t.Fatalf("CLI sign-in not identified: %v", err)
	}
	t.Setenv("DARI_API_KEY", "fixture")
	status, err = readComputerStatus(context.Background())
	if err != nil || !status.SignedIn || status.UserEmail != "" {
		t.Fatalf("key attributed to browser account: %v", err)
	}
}
