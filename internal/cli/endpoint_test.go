package cli

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

const endpointGrantsJSON = `{"grants":[` +
	`{"id":"lgr_app","app_name":"Notes","endpoint":false,"credential_ids":["cred_codex"],"limits":[]},` +
	`{"id":"lgr_me","app_name":"Cursor","endpoint":true,"credential_ids":["cred_codex","cred_key"],` +
	`"limits":[{"credential_id":"cred_codex","max_percent":70}],` +
	`"spend":[{"credential_id":"cred_codex","spent_usd":3.5,"max_percent":70,"used_percent":40,"reached":false}]}]}`

// The routing service's Link routes, recording each request's body.
func endpointTestServer(t *testing.T, bodies map[string]map[string]any) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := r.Method + " " + r.URL.Path
		if raw, _ := io.ReadAll(r.Body); len(raw) > 0 {
			var body map[string]any
			if err := json.Unmarshal(raw, &body); err != nil {
				t.Fatalf("decode %s: %v", route, err)
			}
			bodies[route] = body
		}
		switch route {
		case "GET /v1/link/grants":
			_, _ = w.Write([]byte(endpointGrantsJSON))
		case "POST /v1/link/endpoints":
			_, _ = w.Write([]byte(`{"grant":{"id":"lgr_new"},"key":"dlk_key_personal"}`))
		case "POST /v1/link/plans":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"id":"cred_or","kind":"api_key","provider":"openrouter","plan":"OpenRouter API Key"}`))
		case "DELETE /v1/link/plans/cred_key":
			_, _ = w.Write([]byte(`{"id":"cred_key","removed":true}`))
		case "PUT /v1/link/devices/gw_1":
			_, _ = w.Write([]byte(`{"id":"gw_1","name":"Work Mac","online":true}`))
		case "DELETE /v1/link/devices/gw_1":
			bodies[route] = map[string]any{}
			_, _ = w.Write([]byte(`{"id":"gw_1","removed":true}`))
		case "PUT /v1/link/grants/lgr_me", "PUT /v1/link/grants/lgr_me/limits":
			_, _ = w.Write([]byte(`{}`))
		default:
			t.Fatalf("unexpected request %s", route)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func runEndpointCmd(t *testing.T, srv *httptest.Server, args ...string) string {
	t.Helper()
	useTestAPIKey(t)
	cmd := newRootCmd("dev")
	var out strings.Builder
	cmd.SetOut(&out)
	cmd.SetArgs(append([]string{"--api-url", srv.URL, "endpoint"}, args...))
	if err := captureStdout(t, func() error { return cmd.Execute() }); err != nil {
		t.Fatalf("dari endpoint %v: %v", args, err)
	}
	return out.String()
}

func TestEndpointCreateSendsPlansWithLimitsAndPrintsAccess(t *testing.T) {
	bodies := map[string]map[string]any{}
	srv := endpointTestServer(t, bodies)

	out := runEndpointCmd(t, srv, "create", "Cursor", "--agree", "--credential", "cred_codex=70%", "--credential", "cred_key=$50")

	want := map[string]any{
		"name":           "Cursor",
		"credential_ids": []any{"cred_codex", "cred_key"},
		"limits": []any{
			map[string]any{"credential_id": "cred_codex", "max_percent": 70.0},
			map[string]any{"credential_id": "cred_key", "monthly_usd": 50.0},
		},
	}
	if got := bodies["POST /v1/link/endpoints"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("body = %#v, want %#v", got, want)
	}
	for _, line := range []string{
		"OpenAI Base URL:     " + srv.URL + "/v1\n",
		"Anthropic Base URL:  " + srv.URL + "\n",
		"API Key:             dlk_key_personal  (Shown Once)\n",
	} {
		if !strings.Contains(out, line) {
			t.Fatalf("output missing %q:\n%s", line, out)
		}
	}
}

func TestEndpointUpdateFindsItByNameAndReplacesPlansAndLimits(t *testing.T) {
	bodies := map[string]map[string]any{}
	srv := endpointTestServer(t, bodies)

	runEndpointCmd(t, srv, "update", "Cursor", "--name", "Zed", "--credential", "cred_key=10")

	if got, want := bodies["PUT /v1/link/grants/lgr_me"], map[string]any{
		"name":           "Zed",
		"credential_ids": []any{"cred_key"},
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("grant body = %#v, want %#v", got, want)
	}
	if got, want := bodies["PUT /v1/link/grants/lgr_me/limits"], map[string]any{
		"limits": []any{map[string]any{"credential_id": "cred_key", "monthly_usd": 10.0}},
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("limits body = %#v, want %#v", got, want)
	}
}

func TestEndpointListShowsOnlyEndpoints(t *testing.T) {
	srv := endpointTestServer(t, map[string]map[string]any{})
	var listed struct {
		Endpoints []struct {
			ID string `json:"id"`
		} `json:"endpoints"`
	}
	useTestAPIKey(t)
	cmd := newRootCmd("dev")
	cmd.SetArgs([]string{"--api-url", srv.URL, "endpoint", "list"})
	out, err := captureStdoutBytes(t, func() error { return cmd.Execute() })
	if err != nil {
		t.Fatalf("dari endpoint list: %v", err)
	}
	if err := json.Unmarshal(out, &listed); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	if len(listed.Endpoints) != 1 || listed.Endpoints[0].ID != "lgr_me" {
		t.Fatalf("endpoints = %#v", listed.Endpoints)
	}
}

func TestEndpointPlansRemoveDeletesTheKey(t *testing.T) {
	srv := endpointTestServer(t, map[string]map[string]any{})
	if out := runEndpointCmd(t, srv, "plans", "remove", "cred_key"); !strings.Contains(out, "Removed cred_key") {
		t.Fatalf("output = %q", out)
	}
}

func TestEndpointPlansAddKeySendsTheKey(t *testing.T) {
	bodies := map[string]map[string]any{}
	srv := endpointTestServer(t, bodies)
	if out := runEndpointCmd(t, srv, "plans", "add-key", "openrouter", "sk-or-1234"); !strings.Contains(out, "Added OpenRouter API Key cred_or") {
		t.Fatalf("output = %q", out)
	}
	if got, want := bodies["POST /v1/link/plans"], map[string]any{"provider": "openrouter", "api_key": "sk-or-1234"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("body = %#v, want %#v", got, want)
	}
}

func TestEndpointCredentialLimitMustBeDollars(t *testing.T) {
	if _, _, err := parseEndpointCredentials([]string{"cred_codex=lots"}); err == nil {
		t.Fatal("want an error for a non-dollar limit")
	}
}

func TestEndpointCreateNeedsAgreementToTheTerms(t *testing.T) {
	bodies := map[string]map[string]any{}
	srv := endpointTestServer(t, bodies)
	useTestAPIKey(t)
	cmd := newRootCmd("dev")
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	cmd.SetArgs([]string{"--api-url", srv.URL, "endpoint", "create", "Cursor", "--credential", "cred_key"})

	err := captureStdout(t, func() error { return cmd.Execute() })

	if err == nil || !strings.Contains(err.Error(), personalEndpointTerms) {
		t.Fatalf("err = %v, want the terms to agree to", err)
	}
	if _, sent := bodies["POST /v1/link/endpoints"]; sent {
		t.Fatal("created an endpoint without agreement")
	}
}

func TestLinkComputersRenameSendsTheName(t *testing.T) {
	bodies := map[string]map[string]any{}
	srv := endpointTestServer(t, bodies)
	useTestAPIKey(t)
	cmd := newRootCmd("dev")
	var out strings.Builder
	cmd.SetOut(&out)
	cmd.SetArgs([]string{"--api-url", srv.URL, "link", "computers", "rename", "gw_1", "Work Mac"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if bodies["PUT /v1/link/devices/gw_1"]["name"] != "Work Mac" || !strings.Contains(out.String(), "Named Work Mac") {
		t.Fatalf("body = %v, output = %q", bodies, out.String())
	}
}

func TestLinkComputersRemove(t *testing.T) {
	bodies := map[string]map[string]any{}
	srv := endpointTestServer(t, bodies)
	useTestAPIKey(t)
	cmd := newRootCmd("dev")
	var out strings.Builder
	cmd.SetOut(&out)
	cmd.SetArgs([]string{"--api-url", srv.URL, "link", "computers", "remove", "gw_1"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if _, sent := bodies["DELETE /v1/link/devices/gw_1"]; !sent || !strings.Contains(out.String(), "Removed gw_1") {
		t.Fatalf("requests = %v, output = %q", bodies, out.String())
	}
}

// The Accounts page lists the plans hosted Dari knows that are not on this
// computer, each with where it is, and leaves this computer's to its gateway.
func TestAccountsListsPlansNotOnThisComputer(t *testing.T) {
	setGatewayEnv(t, "")
	if err := gateway.Save(gateway.Settings{GatewayID: "gw_here", LocalKey: "dgw_local"}); err != nil {
		t.Fatal(err)
	}
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method+" "+r.URL.Path != "GET /v1/link/plans" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"plans":[
			{"id":"ldp_here","kind":"anthropic_claude_code","title":"Claude","account_email":"ada@example.com","kept_by":"device","device":{"id":"gw_here","name":"Mac mini","online":true}},
			{"id":"ldp_there","kind":"anthropic_claude_code","title":"Claude","account_email":"ada@example.com","kept_by":"device","device":{"id":"gw_there","name":"MacBook Pro","online":false}},
			{"id":"lkp_kept","kind":"openai_codex","title":"ChatGPT","account_email":null,"kept_by":"dari"},
			{"id":"lkp_app","kind":"api_key","title":"OpenRouter","plan":"OpenRouter API Key","account_email":null,"kept_by":"app"}
		]}`))
	}))
	t.Cleanup(srv.Close)
	page := accountsPage{link: api.New(srv.URL).WithBearer("key")}

	got := []string{}
	for _, plan := range page.plansElsewhere(context.Background()) {
		got = append(got, plan.ID+": "+plan.name()+" / "+plan.where())
	}
	want := []string{"ldp_there: Claude / MacBook Pro (Offline)", "lkp_kept: ChatGPT / Kept on Dari", "lkp_app: OpenRouter API Key / Kept by an App"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("elsewhere = %q, want %q", got, want)
	}

	// The page still opens when the listing fails, and a page with no Link API lists none.
	status = http.StatusInternalServerError
	if plans := page.plansElsewhere(context.Background()); len(plans) != 0 {
		t.Fatalf("a failed listing gave %v", plans)
	}
	if plans := (accountsPage{}).plansElsewhere(context.Background()); len(plans) != 0 {
		t.Fatalf("a page without Link gave %v", plans)
	}
}
