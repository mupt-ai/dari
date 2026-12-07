package cli

import (
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/gateway"
)

// Signed out, launches run on this computer's own gateway, with a key made
// the first time and kept after; signed in, the same gateway runs connected,
// so no standalone gateway stands in the way.
func TestStandaloneGatewayFollowsSignIn(t *testing.T) {
	setGatewayEnv(t, "")
	t.Setenv("DARI_GATEWAY_KEY", "")

	gw, err := standaloneGateway()
	if err != nil || gw == nil || !gw.local || gw.url != gateway.LocalURL() || gw.key == "" {
		t.Fatalf("signed out: gateway = %+v, %v", gw, err)
	}
	again, err := standaloneGateway()
	if err != nil || again.key != gw.key {
		t.Fatalf("the gateway's key changed: %q, then %+v, %v", gw.key, again, err)
	}

	t.Setenv("DARI_API_KEY", "dari_management")
	if gw, err := standaloneGateway(); err != nil || gw != nil {
		t.Fatalf("signed in: gateway = %+v, %v; want none", gw, err)
	}

	// The key a parent launch exported for its agent is its gateway's, so a
	// launch inside that agent is no more signed in than the parent was.
	t.Setenv("DARI_API_KEY", "")
	t.Setenv("DARI_ROUTING_API_KEY", "dgw_parent")
	t.Setenv(launchedRoutingKeyEnv, "1")
	if gw, err := standaloneGateway(); err != nil || gw == nil || !gw.local {
		t.Fatalf("inside a launch: gateway = %+v, %v", gw, err)
	}
	t.Setenv(launchedRoutingKeyEnv, "")
	if gw, err := standaloneGateway(); err != nil || gw != nil {
		t.Fatalf("a routing key the user set: gateway = %+v, %v; want none", gw, err)
	}
}

// DARI_GATEWAY_URL names the gateway to route through, signed in or not.
func TestEnvironmentGatewayOverridesSignIn(t *testing.T) {
	setGatewayEnv(t, "http://gateway.test:8080")
	t.Setenv("DARI_API_KEY", "dari_management")
	gw, err := standaloneGateway()
	if err != nil || gw == nil || gw.local || gw.url != "http://gateway.test:8080" || gw.key != gatewayTestKey {
		t.Fatalf("gateway = %+v, %v", gw, err)
	}
}

// Signed out without a terminal, a launch asks nothing: it runs on this
// computer's gateway.
func TestAgentGatewayAsksNothingWithoutATerminal(t *testing.T) {
	setGatewayEnv(t, "")
	t.Setenv("DARI_GATEWAY_KEY", "")
	gw, err := agentGateway(t.Context(), strings.NewReader(""), &strings.Builder{})
	if err != nil || gw == nil || !gw.local {
		t.Fatalf("gateway = %+v, %v", gw, err)
	}
}
