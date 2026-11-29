package auth

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/mupt-ai/dari/internal/state"
)

func TestAddAndVerifyPhoneStoresSessionAndBootstraps(t *testing.T) {
	t.Setenv(EnvAPIKey, "")
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())

	var updated, verified map[string]string
	supabase := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer access" {
			t.Errorf("authorization = %q", r.Header.Get("Authorization"))
		}
		switch r.URL.Path {
		case "/auth/v1/user":
			_ = json.NewDecoder(r.Body).Decode(&updated)
			_, _ = w.Write([]byte(`{}`))
		case "/auth/v1/verify":
			_ = json.NewDecoder(r.Body).Decode(&verified)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "access2", "refresh_token": "refresh2", "expires_in": 3600,
				"user": map[string]any{"id": "u1", "email": "a@b.co", "phone": "15551234567"},
			})
		default:
			t.Errorf("unexpected %s", r.URL.Path)
		}
	}))
	defer supabase.Close()
	bootstrapToken := ""
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/me/bootstrap" {
			bootstrapToken = r.Header.Get("Authorization")
			_, _ = w.Write([]byte(`{}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"supabase_url": supabase.URL, "supabase_publishable_key": "pk",
		})
	}))
	defer apiServer.Close()

	expiresAt := time.Now().Add(time.Hour).Unix()
	if err := state.Save(&state.CliState{
		APIURL:          apiServer.URL,
		SupabaseSession: &state.SupabaseSession{AccessToken: "access", RefreshToken: "refresh", ExpiresAt: &expiresAt, Email: "a@b.co"},
		Organizations:   map[string]state.Organization{},
	}); err != nil {
		t.Fatal(err)
	}

	if err := AddPhone(t.Context(), apiServer.URL, "+15551234567"); err != nil {
		t.Fatal(err)
	}
	if updated["phone"] != "+15551234567" {
		t.Fatalf("update body = %v", updated)
	}
	if _, err := VerifyPhone(t.Context(), apiServer.URL, "+15551234567", "123456"); err != nil {
		t.Fatal(err)
	}
	if verified["type"] != "phone_change" || verified["token"] != "123456" {
		t.Fatalf("verify body = %v", verified)
	}
	if bootstrapToken != "Bearer access2" {
		t.Fatalf("bootstrap authorization = %q", bootstrapToken)
	}
	status, err := CurrentStatus(apiServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	if status.Phone != "+15551234567" || status.Email != "a@b.co" {
		t.Fatalf("status = %+v", status)
	}
}
