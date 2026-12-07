package cli

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/state"
)

// signInToTwoOrgs is a hosted machine signed in with org_a current and org_b
// beside it, each with its managed key cached.
func signInToTwoOrgs(t *testing.T, apiURL string) {
	t.Helper()
	setGatewayEnv(t, "")
	t.Setenv("DARI_GATEWAY_KEY", "")
	t.Setenv("DARI_API_URL", apiURL)
	t.Setenv(launchedRoutingKeyEnv, "")
	expires := time.Now().Add(time.Hour).Unix()
	if err := state.Save(&state.CliState{
		APIURL:          apiURL,
		SupabaseSession: &state.SupabaseSession{AccessToken: "user-jwt", RefreshToken: "refresh-token", ExpiresAt: &expires},
		CurrentOrgID:    "org_a",
		Organizations: map[string]state.Organization{
			"org_a": {ID: "org_a", Name: "Org A", Slug: "a", Role: "owner", APIKey: "dari_a"},
			"org_b": {ID: "org_b", Name: "Org B", Slug: "b", Role: "owner", APIKey: "dari_b"},
		},
	}); err != nil {
		t.Fatal(err)
	}
}

// savedCurrentOrg is the current organization on disk, which every other
// process sees.
func savedCurrentOrg(t *testing.T) string {
	t.Helper()
	s, err := state.Load()
	if err != nil {
		t.Fatal(err)
	}
	return s.CurrentOrgID
}

func routingServedBy(t *testing.T, server *httptest.Server) {
	t.Helper()
	target, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	routing, err := url.Parse(routingBaseURL)
	if err != nil {
		t.Fatal(err)
	}
	original := http.DefaultTransport
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != routing.Host {
			return original.RoundTrip(r)
		}
		redirected := r.Clone(r.Context())
		redirected.URL.Scheme, redirected.URL.Host, redirected.Host = target.Scheme, target.Host, target.Host
		return original.RoundTrip(redirected)
	})
	t.Cleanup(func() { http.DefaultTransport = original })
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A launch runs through this computer's gateway, connected with the
// organization's routing key, which lists the router's models with its own
// key.
func TestLaunchRunsThroughTheComputersGateway(t *testing.T) {
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rtr_a/v1/models" || r.Header.Get("Authorization") != "Bearer gateway-key" {
			t.Errorf("gateway got %s %s (%s)", r.Method, r.URL.Path, r.Header.Get("Authorization"))
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = io.WriteString(w, `{"models":[{"slug":"dari/routing","context_window":272000}]}`)
	}))
	defer gw.Close()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		org := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer dari_")
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/organizations/current/api-keys":
			_ = json.NewEncoder(w).Encode(map[string]string{"api_key": "route_" + org})
		case "GET /v1/organizations/current/routers":
			_ = json.NewEncoder(w).Encode(map[string]any{"routers": []map[string]any{}})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer api.Close()
	signInToTwoOrgs(t, api.URL)
	t.Setenv("CODEX_HOME", t.TempDir())
	var connected []string
	launchGateway = func(_ context.Context, hostedKey string, _ io.Writer) (*gatewayConfig, error) {
		connected = append(connected, hostedKey)
		return &gatewayConfig{url: gw.URL, key: "gateway-key", local: true}, nil
	}
	t.Cleanup(func() { launchGateway = passThroughGateway })

	launch := agentLaunch{name: "codex", args: []string{"--router", "rtr_a", "exec", "hi"}}
	key, baseURL, _, err := resolveAgentRouting(context.Background(), &launch, strings.NewReader(""), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if key != "gateway-key" || baseURL != gw.URL+"/rtr_a" || !slices.Equal(connected, []string{"route_a"}) {
		t.Fatalf("key = %q, baseURL = %q, connected = %v", key, baseURL, connected)
	}

	// Setup writes the same route, so the agent run directly reaches a plan
	// kept on this computer.
	launch = agentLaunch{name: "codex", setupCLI: true, args: []string{"--router", "rtr_a"}}
	key, baseURL, _, err = resolveAgentRouting(context.Background(), &launch, strings.NewReader(""), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if key != "gateway-key" || baseURL != gw.URL+"/rtr_a" {
		t.Fatalf("setup: key = %q, baseURL = %q", key, baseURL)
	}
}

func TestHostedLaunchListsModelsForEachHarness(t *testing.T) {
	for _, tc := range []struct{ name, harness string }{
		{"claude", "claude_code"}, {"codex", "codex"}, {"muse", "muse_code"},
		{"opencode", "opencode"}, {"pi", "pi"}, {"openclaw", "openclaw"}, {"hermes", "hermes"}, {"agy", "antigravity"}, {"grok", "grok_build"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			routing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Dari-Client-Harness") != tc.harness {
					w.WriteHeader(http.StatusFailedDependency)
					return
				}
				_, _ = io.WriteString(w, `{"models":[{"slug":"dari/model/anthropic/claude"}]}`)
			}))
			defer routing.Close()
			routingServedBy(t, routing)
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/organizations/current/api-keys":
					_, _ = io.WriteString(w, `{"api_key":"route_a"}`)
				case "/v1/organizations/current/routers":
					_, _ = io.WriteString(w, `{"routers":[{"id":"rtr_a","name":"Test"}]}`)
				default:
					http.NotFound(w, r)
				}
			}))
			defer api.Close()
			signInToTwoOrgs(t, api.URL)
			launch := agentLaunch{name: tc.name, args: []string{"--router", "rtr_a"}}
			_, _, models, err := resolveAgentRouting(t.Context(), &launch, strings.NewReader(""), io.Discard)
			if err != nil || len(models.Enabled) != 1 || models.Enabled[0] != "anthropic/claude" {
				t.Fatalf("models = %+v, err = %v", models, err)
			}
		})
	}
}
