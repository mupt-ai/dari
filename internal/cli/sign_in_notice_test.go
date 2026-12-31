package cli

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/mupt-ai/dari/internal/api"
)

func TestSignInNotice(t *testing.T) {
	now := time.Now()
	at := func(d time.Duration) *string {
		text := now.Add(d).Format(time.RFC3339Nano)
		return &text
	}
	for _, tc := range []struct {
		name    string
		plan    subscriptionCredential
		notice  string
		expired bool
	}{
		{"good", subscriptionCredential{}, "", false},
		{"refused", subscriptionCredential{NeedsReconnect: true}, "Sign-in expired", true},
		{"far off", subscriptionCredential{SignInExpiresAt: at(96 * time.Hour)}, "", false},
		{"soon", subscriptionCredential{SignInExpiresAt: at(48 * time.Hour)}, "Sign-in ends by " + now.Add(48*time.Hour).Format("Jan 2"), false},
		{"past", subscriptionCredential{SignInExpiresAt: at(-time.Hour)}, "Sign-in expired", true},
	} {
		if notice, expired := signInNotice(tc.plan, now); notice != tc.notice || expired != tc.expired {
			t.Errorf("%s: %q, %v", tc.name, notice, expired)
		}
	}
}

// Accounts says an expired sign-in in red above the plan's real usage, and
// says why a provider paused a plan that is at no limit.
func TestAccountsHighlightWhatStopsAPlan(t *testing.T) {
	soon, week := time.Now().Add(10*time.Minute).Format(time.RFC3339), time.Now().Add(96*time.Hour).Format(time.RFC3339)
	reason := "Anthropic does not allow OAuth for this organization."
	usage := func(used float64) *subscriptionUsage {
		return &subscriptionUsage{Windows: []subscriptionUsageWindow{{Label: "Weekly", Minutes: 10080, Utilization: used, ResetsAt: week}}}
	}
	lines := func(plan subscriptionCredential) []string {
		return subscriptionDetailLines(plan, subscriptionColumnsFor([]subscriptionCredential{plan}))
	}
	expired := subscriptionCredential{NeedsReconnect: true, UnavailableUntil: &soon, UnavailableReason: &reason, Usage: usage(.11)}
	if got := lines(expired); len(got) != 2 || !strings.Contains(got[0], ansiRed+"Sign-in expired") || !strings.Contains(got[1], "11% used") {
		t.Fatalf("expired: %q", got)
	}
	if status := subscriptionStatus(expired); status != "needs_reconnect" {
		t.Fatal(status)
	}
	paused := subscriptionCredential{UnavailableUntil: &soon, UnavailableReason: &reason, Usage: usage(.11)}
	if got := lines(paused); len(got) != 2 || !strings.Contains(got[0], ansiRed+reason) {
		t.Fatalf("paused: %q", got)
	}
	paused.Usage = usage(1)
	if got := lines(paused); len(got) != 1 || !strings.Contains(got[0], usageLimitReached) {
		t.Fatalf("at its limit: %q", got)
	}
}

func signInGateway(t *testing.T, credentials string) *api.Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"credentials":[`+credentials+`]}`)
	}))
	t.Cleanup(server.Close)
	return api.New(server.URL)
}

const (
	goodPlan    = `{"id":"a","name":"GOOD","oauth_provider":"openai_codex","credential_scope":"user","safe_metadata":{"account_email":"good@example.com"}}`
	expiredPlan = `{"id":"b","name":"OLD","oauth_provider":"anthropic_claude_code","credential_scope":"user","needs_reconnect":true,"safe_metadata":{"account_email":"old@example.com"}}`
)

func TestLaunchWithNoTerminalPrintsExpiredAccounts(t *testing.T) {
	var out bytes.Buffer
	if err := offerReconnect(context.Background(), signInGateway(t, goodPlan+","+expiredPlan), strings.NewReader(""), &out); err != nil {
		t.Fatal(err)
	}
	if want := "Claude Code · old@example.com: Sign-in expired. Run `dari accounts` to reconnect it.\n"; out.String() != want {
		t.Fatalf("got %q, want %q", out.String(), want)
	}
	out.Reset()
	if err := offerReconnect(context.Background(), signInGateway(t, goodPlan), strings.NewReader(""), &out); err != nil || out.Len() != 0 {
		t.Fatalf("a good sign-in: %q, %v", out.String(), err)
	}
}

// The page names the account, goes on by itself when nobody is there, and
// obeys a key when somebody is.
func TestLaunchPageOffersToReconnectExpiredAccounts(t *testing.T) {
	if !loginInputPolling {
		t.Skip("the page needs input polling")
	}
	for _, tc := range []struct {
		name, key string
		wait      time.Duration
		want      error
	}{
		{"nobody there", "", time.Second, nil},
		{"continue", "2", time.Minute, nil},
		{"quit", "q", time.Minute, errAgentQuit},
	} {
		t.Run(tc.name, func(t *testing.T) {
			master, slave, err := pty.Open()
			if err != nil {
				t.Fatal(err)
			}
			defer master.Close()
			defer slave.Close()
			if err := pty.Setsize(slave, &pty.Winsize{Rows: 36, Cols: 110}); err != nil {
				t.Fatal(err)
			}
			timer := time.AfterFunc(10*time.Second, func() { master.Close() })
			defer timer.Stop()
			shown := make(chan string, 1)
			go func() {
				var screen strings.Builder
				buf := make([]byte, 4096)
				for {
					n, err := master.Read(buf)
					if err != nil {
						return
					}
					screen.Write(buf[:n])
					if text := stripAgentANSI(screen.String()); strings.Contains(text, "Continue Without Reconnecting") && strings.Contains(text, "Continuing in") {
						shown <- text
						_, _ = io.WriteString(master, tc.key)
						_, _ = io.Copy(io.Discard, master)
						return
					}
				}
			}()
			err = offerReconnectOn(context.Background(), signInGateway(t, goodPlan+","+expiredPlan), slave, slave, true, tc.wait)
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			text := <-shown
			if !strings.Contains(text, "Sign-In Expired") || !strings.Contains(text, "Reconnect Claude Code · old@example.com") || strings.Contains(text, "good@example.com") {
				t.Fatalf("page:\n%s", text)
			}
		})
	}
}

func TestRefreshedUsageShowsASignInThatJustExpired(t *testing.T) {
	cached := subscriptionCredential{ID: "a", SafeMetadata: map[string]string{"account_email": "me"}}
	fresh := cached
	fresh.NeedsReconnect = true
	if got := withRefreshedUsage([]subscriptionCredential{cached}, []subscriptionCredential{fresh}); !got[0].NeedsReconnect {
		t.Fatal("the refresh found the sign-in expired and the page did not say so")
	}
}
