package auth

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/state"
)

func TestListOrganizationsEnsuresManagedKeyWhenCurrentOrgChanges(t *testing.T) {
	t.Setenv(EnvAPIKey, "")
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())

	expiresAt := time.Now().Add(time.Hour).Unix()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "Bearer user-jwt" {
			t.Fatalf("Authorization = %q", auth)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/organizations":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"organizations": []map[string]string{{
					"id": "org_new", "name": "New Org", "slug": "new", "role": "owner",
				}},
			})
		case "POST /v1/organizations/org_new/managed-cli-key/ensure":
			_ = json.NewEncoder(w).Encode(map[string]string{"api_key": "dari_new"})
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()

	if err := state.Save(&state.CliState{
		APIURL: srv.URL,
		SupabaseSession: &state.SupabaseSession{
			AccessToken:  "user-jwt",
			RefreshToken: "refresh-token",
			ExpiresAt:    &expiresAt,
		},
		CurrentOrgID: "org_old",
		Organizations: map[string]state.Organization{
			"org_old": {ID: "org_old", Name: "Old Org", Slug: "old", Role: "owner", APIKey: "dari_old"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	s, orgs, err := ListOrganizations(t.Context(), srv.URL)
	if err != nil {
		t.Fatalf("ListOrganizations: %v", err)
	}
	if len(orgs) != 1 || orgs[0].ID != "org_new" {
		t.Fatalf("orgs = %#v", orgs)
	}
	org := s.CurrentOrg()
	if org == nil || org.ID != "org_new" || org.APIKey != "dari_new" {
		t.Fatalf("current org = %#v", org)
	}
}

// saveTwoOrgs signs in with org_a current and org_b beside it, holding the
// managed key keyB ("" for none).
func saveTwoOrgs(t *testing.T, apiURL, keyB string, expiresAt time.Time) {
	t.Helper()
	t.Setenv(EnvAPIKey, "")
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	expires := expiresAt.Unix()
	if err := state.Save(&state.CliState{
		APIURL: apiURL,
		SupabaseSession: &state.SupabaseSession{
			AccessToken:  "user-jwt",
			RefreshToken: "refresh-token",
			ExpiresAt:    &expires,
		},
		CurrentOrgID: "org_a",
		Organizations: map[string]state.Organization{
			"org_a": {ID: "org_a", Name: "Org A", Slug: "a", Role: "owner", APIKey: "dari_a"},
			"org_b": {ID: "org_b", Name: "Org B", Slug: "b", Role: "owner", APIKey: keyB},
		},
	}); err != nil {
		t.Fatal(err)
	}
}

// savedOrgs is the state on disk: the saved current organization, which
// replacing a key must not change, and each organization's managed key.
func savedOrgs(t *testing.T) (string, map[string]string) {
	t.Helper()
	s, err := state.Load()
	if err != nil {
		t.Fatal(err)
	}
	keys := map[string]string{}
	for id, org := range s.Organizations {
		keys[id] = org.APIKey
	}
	return s.CurrentOrgID, keys
}

func TestReplaceOrgKeyKeepsAKeyAnotherProcessStored(t *testing.T) {
	var ensures atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method+" "+r.URL.Path != "POST /v1/organizations/org_b/managed-cli-key/ensure" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		ensures.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]string{"api_key": "dari_b_new"})
	}))
	defer srv.Close()
	saveTwoOrgs(t, srv.URL, "dari_b_refused", time.Now().Add(time.Hour))

	for range 2 {
		// The second caller's refused key was already replaced.
		if err := ReplaceOrgKey(t.Context(), srv.URL, "org_b", "dari_b_refused"); err != nil {
			t.Fatal(err)
		}
	}
	if got := ensures.Load(); got != 1 {
		t.Fatalf("ensure requests = %d, want 1", got)
	}
	if current, keys := savedOrgs(t); current != "org_a" || keys["org_a"] != "dari_a" || keys["org_b"] != "dari_b_new" {
		t.Fatalf("saved current org = %q, keys = %v", current, keys)
	}
}
