package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

func TestPrivateModeSetsThisComputersGateway(t *testing.T) {
	// Signed in, this computer's gateway is connected to Dari.
	t.Setenv("DARI_API_KEY", "dari_management")
	if err := gateway.Save(gateway.Settings{LocalKey: "local"}); err != nil {
		t.Fatal(err)
	}
	private := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/gateway/private" {
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodPut {
			var body struct{ Private bool }
			_ = json.NewDecoder(r.Body).Decode(&body)
			private = body.Private
		}
		_ = json.NewEncoder(w).Encode(map[string]bool{"private": private})
	}))
	defer server.Close()
	original := computerClient
	computerClient = func(context.Context, io.Reader, io.Writer) (*api.Client, error) {
		return api.New(server.URL), nil
	}
	t.Cleanup(func() { computerClient = original })

	for _, tc := range []struct{ args, want string }{
		{"private on", "Private mode is on: this computer's requests stay out of Activity.\n"},
		{"private", "Private mode is on: this computer's requests stay out of Activity.\n"},
		{"private off", "Private mode is off: this computer's requests show in Activity.\n"},
	} {
		var out bytes.Buffer
		cmd := newRootCmd("dev")
		cmd.SetOut(&out)
		cmd.SetArgs(strings.Fields(tc.args))
		if err := cmd.Execute(); err != nil || out.String() != tc.want {
			t.Fatalf("%s: %q, %v", tc.args, out.String(), err)
		}
	}
}

func TestPrivateModeDoesNotApplyWhileSignedOut(t *testing.T) {
	setGatewayEnv(t, "")
	t.Setenv("DARI_GATEWAY_KEY", "")
	cmd := newRootCmd("dev")
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	cmd.SetArgs([]string{"private", "on"})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "needs this computer signed in") {
		t.Fatal(err)
	}
}
