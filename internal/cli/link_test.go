package cli

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/gateway"
	"github.com/mupt-ai/dari/internal/state"
)

// fakeComputer stands in for this computer's gateway start and launchd,
// counting each.
func fakeComputer(t *testing.T) (starts, loginItems *int) {
	t.Helper()
	starts, loginItems = new(int), new(int)
	realStart, realInstall, realRemove, realLoad := startComputerGateway, installLoginItem, removeLoginItem, loadLoginItem
	startComputerGateway = func(context.Context) error { *starts++; return nil }
	installLoginItem = func(string) (bool, error) { *loginItems++; return true, nil }
	removeLoginItem = func() (bool, error) { *loginItems--; return true, nil }
	t.Cleanup(func() {
		startComputerGateway, installLoginItem, removeLoginItem, loadLoginItem = realStart, realInstall, realRemove, realLoad
	})
	return starts, loginItems
}

func runLinkCmd(t *testing.T, args ...string) (string, error) {
	t.Helper()
	cmd := newRootCmd("test")
	var out strings.Builder
	cmd.SetOut(&out)
	cmd.SetErr(&out)
	cmd.SetArgs(append([]string{"link"}, args...))
	err := cmd.Execute()
	return out.String(), err
}

// Pairing redeems the code as this computer, saves the device token the
// gateway serves Link with, restarts the gateway, and keeps it running;
// unpairing tells Dari with that token and undoes all of it.
func TestLinkPairAndUnpair(t *testing.T) {
	setGatewayEnv(t, "")
	starts, loginItems := fakeComputer(t)
	var unpairAuth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/link/devices/pair":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["code"] != "K7Q-4XP" {
				http.Error(w, `{"error":{"code":"link_pairing_invalid"}}`, http.StatusNotFound)
				return
			}
			if !strings.HasPrefix(body["gateway_id"], "gw_") || body["name"] == "" || body["platform"] == "" {
				t.Errorf("pair body = %v", body)
			}
			_, _ = w.Write([]byte(`{"device_token":"ldv_1","user":{"email":"ada@example.com"},"relay_url":"https://relay.example/"}`))
		case "/v1/link/devices/unpair":
			unpairAuth = r.Header.Get("Authorization")
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	}))
	t.Cleanup(server.Close)

	if out, err := runLinkCmd(t, "pair", "zzz-zzz", "--url", server.URL); err == nil || !strings.Contains(err.Error(), "expired or was already used") {
		t.Fatalf("bad code: %v %s", err, out)
	}
	if saved, _, _ := gateway.Load(); saved.LinkDeviceToken != "" || *starts != 0 {
		t.Fatalf("a refused code changed this computer: %+v, %d starts", saved, *starts)
	}

	out, err := runLinkCmd(t, "pair", "k7q-4xp", "--url", server.URL)
	if err != nil || !strings.Contains(out, "Paired with ada@example.com") {
		t.Fatalf("pair: %v %s", err, out)
	}
	saved, _, err := gateway.Load()
	if err != nil || saved.LinkDeviceToken != "ldv_1" || saved.LinkRelayURL != "https://relay.example" || saved.LinkURL != server.URL {
		t.Fatalf("saved = %+v, %v", saved, err)
	}
	if *starts != 1 || *loginItems != 1 {
		t.Fatalf("starts %d, login items %d", *starts, *loginItems)
	}

	out, err = runLinkCmd(t, "status", "--json")
	var status linkStatus
	if err != nil || json.Unmarshal([]byte(out), &status) != nil {
		t.Fatalf("status: %v %s", err, out)
	}
	if !status.Paired || status.UserEmail != "ada@example.com" || status.Device.ID != saved.GatewayID || status.AddPlanURL != server.URL+"/v1/link/connections/add" {
		t.Fatalf("status = %+v", status)
	}

	if out, err := runLinkCmd(t, "pause"); err != nil || !strings.Contains(out, "Paused") {
		t.Fatalf("pause: %v %s", err, out)
	}
	if saved, _, _ := gateway.Load(); !saved.LinkPaused || saved.LinkDeviceToken != "ldv_1" || *starts != 2 {
		t.Fatalf("paused = %+v, %d starts", saved, *starts)
	}

	if out, err := runLinkCmd(t, "unpair"); err != nil || !strings.Contains(out, "Unpaired") {
		t.Fatalf("unpair: %v %s", err, out)
	}
	if unpairAuth != "Bearer ldv_1" {
		t.Fatalf("unpair Authorization = %q", unpairAuth)
	}
	saved, _, _ = gateway.Load()
	if saved.LinkDeviceToken != "" || saved.LinkRelayURL != "" || saved.LinkPaused || saved.GatewayID == "" {
		t.Fatalf("after unpair = %+v", saved)
	}
	// No agent is set up to run directly, so nothing keeps the gateway running.
	if *loginItems != 0 {
		t.Fatalf("login items = %d", *loginItems)
	}
}

// `dari link keep` points the login item at this dari and changes nothing
// else: a paused Mac stays paused, and the gateway is not restarted.
func TestLinkKeepOnlyPointsTheLoginItemHere(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	starts, loginItems := fakeComputer(t)
	if err := gateway.Save(gateway.Settings{LinkDeviceToken: "ldv_1", LinkRelayURL: "https://relay.test", LinkPaused: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := runLinkCmd(t, "keep"); err != nil {
		t.Fatal(err)
	}
	saved, _, _ := gateway.Load()
	if !saved.LinkPaused || saved.LinkDeviceToken != "ldv_1" || *starts != 0 || *loginItems != 1 {
		t.Fatalf("saved %+v, %d starts, %d login items", saved, *starts, *loginItems)
	}
	// A login item that will not load fails the command, so the app tries again.
	loadLoginItem = func() error { return errors.New("launchd said no") }
	if _, err := runLinkCmd(t, "keep"); err == nil {
		t.Fatal("keep succeeded with a login item that did not load")
	}
}

// Pausing and resuming change what the gateway serves, not where launchd
// starts it from: that is `pair` and `keep`.
func TestLinkPauseAndResumeLeaveTheLoginItemAlone(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	starts, loginItems := fakeComputer(t)
	if err := gateway.Save(gateway.Settings{LinkDeviceToken: "ldv_1", LinkRelayURL: "https://relay.test"}); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"pause", "resume"} {
		if _, err := runLinkCmd(t, command); err != nil {
			t.Fatal(err)
		}
	}
	saved, _, _ := gateway.Load()
	if saved.LinkPaused || *starts != 2 || *loginItems != 0 {
		t.Fatalf("saved %+v, %d starts, %d login items", saved, *starts, *loginItems)
	}
}

func TestLinkStatusIdentifiesCLISessionButNotKeyOverride(t *testing.T) {
	setGatewayEnv(t, "")
	if err := state.Save(&state.CliState{SupabaseSession: &state.SupabaseSession{Email: "demo@example.com"}}); err != nil {
		t.Fatal(err)
	}
	status, err := readLinkStatus(context.Background())
	if err != nil || !status.SignedIn || status.Paired || status.UserEmail != "demo@example.com" {
		t.Fatalf("CLI sign-in not identified: %v", err)
	}
	t.Setenv("DARI_API_KEY", "fixture")
	status, err = readLinkStatus(context.Background())
	if err != nil || !status.SignedIn || status.UserEmail != "" {
		t.Fatalf("key attributed to browser account: %v", err)
	}
}
