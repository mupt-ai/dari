package cli

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

func useTestAPIKey(t *testing.T) {
	t.Helper()
	t.Setenv("DARI_API_KEY", "dari_test")
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
}

// servePlansFrom makes the server at url this computer's gateway: it has a
// stored database, so its plans are read, and computerClient reaches url with
// the gateway's key. Call it after DARI_CONFIG_DIR is set.
func servePlansFrom(t *testing.T, url string) {
	t.Helper()
	storeGatewayDatabase(t)
	original := computerClient
	computerClient = func(context.Context, io.Reader, io.Writer) (*api.Client, error) {
		return api.New(url).WithBearer(gatewayTestKey), nil
	}
	t.Cleanup(func() { computerClient = original })
}

// storeGatewayDatabase saves this computer's gateway settings with a stored
// database, so its plans are read.
func storeGatewayDatabase(t *testing.T) {
	t.Helper()
	if err := gateway.Save(gateway.Settings{GatewayID: "gw_here", LocalKey: "local", EncryptionKey: "k"}); err != nil {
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

// planRow is a plan of provider as a gateway lists it.
func planRow(provider string) subscriptionCredential {
	return subscriptionCredential{Name: provider, CredentialScope: "user", OAuthProvider: provider}
}

func agentKeyCredential(id, provider, label string) map[string]any {
	return map[string]any{"id": id, "provider": provider, "credential_scope": "organization", "auth_scheme": "api_key", "label": label}
}

// newAgentTestServer serves handler.
func newAgentTestServer(handler http.Handler) *httptest.Server {
	return httptest.NewServer(handler)
}

func choiceIDs(choices []agentModelChoice) []string {
	ids := make([]string, len(choices))
	for i, choice := range choices {
		ids[i] = choice.ID
	}
	return ids
}
