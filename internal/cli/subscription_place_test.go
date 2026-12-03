package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

func TestSubscriptionPlacesOfferEachProvidersDefaultFirst(t *testing.T) {
	// Only Cloud plans may live on Dari; every other plan lives on this computer.
	for provider, want := range map[agentSubscriptionProvider]string{
		claudeSubscription:          "computer",
		museSubscription:            "computer",
		codexSubscription:           "computer",
		grokSubscription:            "computer",
		opencodeGoSubscription:      "computer",
		vercelTokenPassSubscription: "dari computer",
	} {
		places := []string{}
		for _, place := range subscriptionPlaces(provider) {
			places = append(places, string(place))
		}
		if got := strings.Join(places, " "); got != want {
			t.Fatalf("%s: %s, want %s", provider.name, got, want)
		}
		// Without a terminal the default is taken.
		place, err := chooseSubscriptionPlace(strings.NewReader(""), &strings.Builder{}, provider, "")
		if err != nil || string(place) != strings.Fields(want)[0] {
			t.Fatalf("%s: %s %v", provider.name, place, err)
		}
	}
}

func TestOnCloudRefusesAPlanDariMayNotHold(t *testing.T) {
	for _, provider := range []agentSubscriptionProvider{claudeSubscription, codexSubscription, museSubscription, grokSubscription, opencodeGoSubscription} {
		_, err := chooseSubscriptionPlace(strings.NewReader(""), &strings.Builder{}, provider, "cloud")
		if err == nil || !strings.Contains(err.Error(), "--on local") {
			t.Fatalf("%s --on cloud: %v", provider.name, err)
		}
		if place, err := chooseSubscriptionPlace(strings.NewReader(""), &strings.Builder{}, provider, "local"); err != nil || place != placeComputer {
			t.Fatalf("%s --on local: %s %v", provider.name, place, err)
		}
	}
	if place, err := chooseSubscriptionPlace(strings.NewReader(""), &strings.Builder{}, vercelTokenPassSubscription, "cloud"); err != nil || place != placeDari {
		t.Fatalf("Vercel Token Pass --on cloud: %s %v", place, err)
	}
}

func TestParseSubscriptionPlace(t *testing.T) {
	for value, want := range map[string]subscriptionPlace{
		"cloud": placeDari, " Cloud ": placeDari, "dari": placeDari,
		"local": placeComputer, "LOCAL": placeComputer, "computer": placeComputer,
	} {
		if got, err := parseSubscriptionPlace(value); err != nil || got != want {
			t.Fatalf("%q: %s, %v", value, got, err)
		}
	}
	if _, err := parseSubscriptionPlace("private"); err == nil || !strings.Contains(err.Error(), "dari private on") {
		t.Fatalf("private: %v", err)
	}
	if _, err := parseSubscriptionPlace("moon"); err == nil {
		t.Fatal("accepted --on moon")
	}
}

func TestFindPlacedSubscriptionAsksWhereWhenBothPlacesMatch(t *testing.T) {
	all := []placedSubscription{
		{subscriptionCredential{Name: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN", OAuthProvider: claudeSubscription.id}, placeDari, "Cloud"},
		{subscriptionCredential{Name: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN", OAuthProvider: claudeSubscription.id}, placeComputer, "Local"},
	}
	if _, err := findPlacedSubscription(all, "claude-code", ""); err == nil || !strings.Contains(err.Error(), "--on cloud or --on local") {
		t.Fatalf("err = %v", err)
	}
	found, err := findPlacedSubscription(all, "anthropic_claude_code_oauth_token", "local")
	if err != nil || found.place != placeComputer {
		t.Fatalf("found %+v, %v", found, err)
	}
}

func TestPlansOnThisComputerCountAsConnected(t *testing.T) {
	useTestAPIKey(t)
	storeGatewayDatabase(t)
	hosted := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"credentials":[]}`))
	}))
	defer hosted.Close()
	computer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"credentials":[
			{"name":"CLAUDE","credential_scope":"user","oauth_provider":"anthropic_claude_code"},
			{"name":"MUSE","credential_scope":"user","oauth_provider":"meta_muse"}]}`))
	}))
	defer computer.Close()
	original := computerClient
	computerClient = func(context.Context, io.Reader, io.Writer, bool) (*api.Client, error) {
		return api.New(computer.URL), nil
	}
	t.Cleanup(func() { computerClient = original })
	connected, err := connectedAgentSubscriptions(context.Background(), api.New(hosted.URL), []agentSubscriptionProvider{claudeSubscription, museSubscription})
	if err != nil || len(connected) != 2 {
		t.Fatalf("connected = %+v, %v", connected, err)
	}
}

// storeGatewayDatabase saves this computer's gateway settings with a stored
// database, so its plans are read.
func storeGatewayDatabase(t *testing.T) {
	t.Helper()
	if err := gateway.Save(gateway.Settings{Mode: gateway.ModeHosted, GatewayID: "gw_here", LocalKey: "local", EncryptionKey: "k"}); err != nil {
		t.Fatal(err)
	}
	dir, err := gateway.Dir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "gateway.db"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
}

// planServer serves credentials as a hosted Dari or gateway subscription API
// would, logging each request and its body. A sign-in connects signedInAs, an
// email, and signedInAccount when it is not empty.
func planServer(t *testing.T, listing map[string]any, signedInAs string, log *[]string, bodies map[string]map[string]any, signedInAccount ...string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		request := r.Method + " " + r.URL.Path
		*log = append(*log, request)
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies[request] = body
		switch {
		case request == "GET /v1/organizations/current/credentials":
			_ = json.NewEncoder(w).Encode(listing)
		case request == "POST /v1/organizations/current/credentials/oauth/sessions":
			_ = json.NewEncoder(w).Encode(agentSubscriptionOAuthStart{
				SessionToken: "session", AuthorizationURL: "https://auth.openai.com/codex/device", UserCode: "ABCD-EFGH",
			})
		case request == "POST /v1/organizations/current/credentials/oauth/sessions/complete":
			metadata := map[string]any{"account_email": signedInAs}
			if len(signedInAccount) > 0 {
				metadata["account_id"] = signedInAccount[0]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name": "OPENAI_CODEX_OAUTH_TOKEN_2", "oauth_provider": "openai_codex",
				"safe_metadata": metadata,
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"name": "ok"})
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// connectCodex runs `dari accounts subscription connect codex --on <on>`
// against hosted, with this computer's gateway served by computer, answering
// each offer to move a plan with move.
func connectCodex(t *testing.T, hosted, computer *httptest.Server, on string, move bool) string {
	t.Helper()
	original, browser, confirm := computerClient, openAgentBrowser, confirmMove
	computerClient = func(context.Context, io.Reader, io.Writer, bool) (*api.Client, error) {
		return api.New(computer.URL), nil
	}
	openAgentBrowser = func(string) bool { return false }
	confirmMove = func(_ io.Reader, stderr io.Writer, s placedSubscription, place subscriptionPlace) (bool, error) {
		fmt.Fprintf(stderr, "offered %s from %s to %s\n", subscriptionName(s.subscriptionCredential), s.where, placeNames[place])
		return move, nil
	}
	t.Cleanup(func() { computerClient, openAgentBrowser, confirmMove = original, browser, confirm })
	var stderr strings.Builder
	cmd := newRootCmd("dev")
	// Enter once the device code is approved.
	cmd.SetIn(strings.NewReader("\n"))
	cmd.SetErr(&stderr)
	cmd.SetArgs([]string{"--api-url", hosted.URL, "accounts", "subscription", "connect", "codex", "--on", on})
	if err := captureStdout(t, cmd.Execute); err != nil {
		t.Fatalf("connect: %v\n%s", err, stderr.String())
	}
	return stderr.String()
}

var codexOnDari = map[string]any{"credentials": []any{map[string]any{
	"name": "OPENAI_CODEX_OAUTH_TOKEN", "credential_scope": "user", "oauth_provider": "openai_codex",
	"safe_metadata": map[string]any{"account_email": "me@example.test"},
}}}

func TestConnectMovesAPlanOnDariToThisComputer(t *testing.T) {
	useTestAPIKey(t)
	var log []string
	bodies := map[string]map[string]any{}
	hosted := planServer(t, codexOnDari, "", &log, bodies)
	computer := planServer(t, nil, "ME@example.test", &log, bodies)

	stderr := connectCodex(t, hosted, computer, "local", true)
	if !strings.Contains(stderr, "offered me@example.test from Cloud to Local") ||
		!strings.Contains(stderr, "me@example.test moved from Cloud to Local") {
		t.Fatalf("stderr = %s", stderr)
	}
	if started := bodies["POST /v1/organizations/current/credentials/oauth/sessions"]; started["moving_from"] != "OPENAI_CODEX_OAUTH_TOKEN" {
		t.Fatalf("start body = %#v, want moving_from", started)
	}
	// The plan on Dari is disconnected only once the sign-in here completes.
	if last := log[len(log)-1]; last != "DELETE /v1/organizations/current/credentials/OPENAI_CODEX_OAUTH_TOKEN" ||
		log[len(log)-2] != "POST /v1/organizations/current/credentials/oauth/sessions/complete" {
		t.Fatalf("requests = %v", log)
	}
}

func TestConnectAnotherAccountLeavesThePlanOnDari(t *testing.T) {
	useTestAPIKey(t)
	var log []string
	bodies := map[string]map[string]any{}
	hosted := planServer(t, codexOnDari, "", &log, bodies)
	computer := planServer(t, nil, "other@example.test", &log, bodies)

	connectCodex(t, hosted, computer, "local", false)
	if started := bodies["POST /v1/organizations/current/credentials/oauth/sessions"]; started == nil || started["moving_from"] != nil {
		t.Fatalf("start body = %#v, want no moving_from", started)
	}
	for _, request := range log {
		if strings.HasPrefix(request, "DELETE ") {
			t.Fatalf("disconnected a plan: %v", log)
		}
	}
}

func TestMoveKeepsTheOldPlanWhenAnotherAccountSignsIn(t *testing.T) {
	useTestAPIKey(t)
	var log []string
	bodies := map[string]map[string]any{}
	hosted := planServer(t, codexOnDari, "", &log, bodies)
	computer := planServer(t, nil, "other@example.test", &log, bodies)

	stderr := connectCodex(t, hosted, computer, "local", true)
	if !strings.Contains(stderr, "Signed in to another account; kept me@example.test on Cloud") || strings.Contains(stderr, "moved") {
		t.Fatalf("stderr = %s", stderr)
	}
	for _, request := range log {
		if strings.HasPrefix(request, "DELETE ") {
			t.Fatalf("disconnected the old plan: %v", log)
		}
	}
}

// One email can hold several ChatGPT workspaces: a sign-in to another
// workspace of the same email is another account, and the old plan stays.
func TestMoveKeepsTheOldPlanWhenAnotherWorkspaceSignsIn(t *testing.T) {
	useTestAPIKey(t)
	var log []string
	bodies := map[string]map[string]any{}
	onDari := map[string]any{"credentials": []any{map[string]any{
		"name": "OPENAI_CODEX_OAUTH_TOKEN", "credential_scope": "user", "oauth_provider": "openai_codex",
		"safe_metadata": map[string]any{"account_email": "me@example.test", "workspace_id": "ws_team"},
	}}}
	hosted := planServer(t, onDari, "", &log, bodies)
	computer := planServer(t, nil, "me@example.test", &log, bodies, "ws_personal")

	stderr := connectCodex(t, hosted, computer, "local", true)
	if !strings.Contains(stderr, "Signed in to another account") {
		t.Fatalf("stderr = %s", stderr)
	}
	for _, request := range log {
		if strings.HasPrefix(request, "DELETE ") {
			t.Fatalf("disconnected the old plan: %v", log)
		}
	}
}
