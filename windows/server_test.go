package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// A fake dari CLI: the commands it was run with, and what each prints.
type fakeCLI struct {
	mu    sync.Mutex
	calls []string
	out   map[string]string
	fail  map[string]string
	hold  chan struct{} // when set, "link pair" waits for it to close
}

func (f *fakeCLI) run(ctx context.Context, args ...string) ([]byte, error) {
	if f.hold != nil && len(args) > 1 && args[1] == "pair" {
		select {
		case <-f.hold:
		case <-ctx.Done(): // as the real one: ended with its context
			return nil, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	line := strings.Join(args, " ")
	f.calls = append(f.calls, line)
	for prefix, text := range f.fail {
		if strings.HasPrefix(line, prefix) {
			return nil, &cliError{text}
		}
	}
	for prefix, out := range f.out {
		if strings.HasPrefix(line, prefix) {
			return []byte(out), nil
		}
	}
	return []byte("{}"), nil
}

type cliError struct{ text string }

func (e *cliError) Error() string { return e.text }

func (f *fakeCLI) ran(prefix string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, call := range f.calls {
		if strings.HasPrefix(call, prefix) {
			return true
		}
	}
	return false
}

func start(t *testing.T, cli *fakeCLI) (*server, *[]string, *httptest.Server) {
	t.Helper()
	var opened []string
	srv := newServer(cli.run, func(page string) error { opened = append(opened, page); return nil })
	srv.linkURL = "https://routing.dari.dev"
	srv.account = func(context.Context, string, string) string { return "" }
	web := httptest.NewServer(srv.handler())
	t.Cleanup(web.Close)
	srv.host = strings.TrimPrefix(web.URL, "http://")
	return srv, &opened, web
}

func call(t *testing.T, srv *server, web *httptest.Server, method, path, body string) (int, string) {
	t.Helper()
	request, _ := http.NewRequest(method, web.URL+path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Dari-Token", srv.token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	text, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(text)
}

func TestOnlyTheWindowCanUseTheServer(t *testing.T) {
	srv, _, web := start(t, &fakeCLI{})
	get := func(host, header, cookie string) int {
		request, _ := http.NewRequest("GET", web.URL+"/api/status", nil)
		request.Host = host
		if header != "" {
			request.Header.Set("X-Dari-Token", header)
		}
		if cookie != "" {
			request.AddCookie(&http.Cookie{Name: "dari", Value: cookie})
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		return response.StatusCode
	}
	if code := get(srv.host, "", ""); code != http.StatusForbidden {
		t.Fatalf("no token: %d", code)
	}
	if code := get(srv.host, "wrong", ""); code != http.StatusForbidden {
		t.Fatalf("wrong token: %d", code)
	}
	// A DNS name pointed at this server is another site, token or not.
	if code := get("evil.example", srv.token, ""); code != http.StatusForbidden {
		t.Fatalf("other host: %d", code)
	}
	if code := get(srv.host, srv.token, ""); code != http.StatusOK {
		t.Fatalf("token: %d", code)
	}
	if code := get(srv.host, "", srv.token); code != http.StatusOK {
		t.Fatalf("cookie: %d", code)
	}
	// A POST that is not JSON is a form from another site.
	request, _ := http.NewRequest("POST", web.URL+"/api/account/sign-out", strings.NewReader("x=1"))
	request.Header.Set("X-Dari-Token", srv.token)
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response, _ := http.DefaultClient.Do(request)
	response.Body.Close()
	if response.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("form post: %d", response.StatusCode)
	}
}

func TestWindowURLWorksOnceAndSetsTheCookie(t *testing.T) {
	srv, _, web := start(t, &fakeCLI{})
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	address := strings.Replace(srv.windowURL(), "http://"+srv.host, web.URL, 1)
	if strings.Contains(address, srv.token) {
		t.Fatal("the window address carries the token")
	}
	response, err := client.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusSeeOther || response.Header.Get("Location") != "/" {
		t.Fatalf("redirect: %d %q", response.StatusCode, response.Header.Get("Location"))
	}
	cookies := response.Cookies()
	if len(cookies) != 1 || cookies[0].Value != srv.token || !cookies[0].HttpOnly {
		t.Fatalf("cookie: %v", cookies)
	}
	// Read from the command line or history afterwards, the address opens nothing.
	response, err = client.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("second use: %d", response.StatusCode)
	}
	// Nor is the token itself an address.
	response, _ = client.Get(web.URL + "/?t=" + srv.token)
	response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("token as ticket: %d", response.StatusCode)
	}
}

func TestStatusPassesPlansThroughWithSignInState(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":false,"gateway":"stopped","plans":[{"provider":"openai_codex","usage":[{"minutes":300,"utilization":0.4,"resets_at":"2026-12-07T00:00:00Z"}],"last_used_at":null}]}`}}
	srv, _, web := start(t, cli)
	srv.signIn = "waiting"
	_, body := call(t, srv, web, "GET", "/api/status", "")
	var status struct {
		SignIn string `json:"sign_in"`
		Plans  []struct {
			Usage []struct{ Utilization float64 }
		}
	}
	if err := json.Unmarshal([]byte(body), &status); err != nil {
		t.Fatal(err)
	}
	if status.SignIn != "waiting" || len(status.Plans) != 1 || status.Plans[0].Usage[0].Utilization != 0.4 {
		t.Fatalf("status: %s", body)
	}
}

// Without automatic updates the status says when a newer Dari is out,
// asked of the CLI once in a while and not on every read, and Download opens
// the page that has it.
func TestStatusSaysWhenANewerDariIsOut(t *testing.T) {
	for _, name := range []string{"CI", "DARI_CLI_VERSION", "DARI_DISABLE_UPDATE_CHECK", "DARI_NO_UPDATE_CHECK"} {
		t.Setenv(name, "")
	}
	cli := &fakeCLI{out: map[string]string{
		"link status":    `{"paired":true}`,
		"update --check": `{"current_version":"1.0.410","latest_version":"v1.0.411","update_available":true}`,
	}}
	var opened []string
	srv := newServer(cli.run, func(url string) error { opened = append(opened, url); return nil })
	changed := make(chan struct{}, 1)
	srv.onChange = func() { changed <- struct{}{} }

	if _, err := srv.status(httptest.NewRequest(http.MethodGet, "/api/status", nil)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changed:
	case <-time.After(2 * time.Second):
		t.Fatal("the newer release was never read")
	}
	out, err := srv.status(httptest.NewRequest(http.MethodGet, "/api/status", nil))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(out.(map[string]json.RawMessage)["update"]); got != `"1.0.411"` {
		t.Fatalf("update = %s", got)
	}
	checks := 0
	cli.mu.Lock()
	for _, call := range cli.calls {
		if call == "update --check" {
			checks++
		}
	}
	cli.mu.Unlock()
	if checks != 1 {
		t.Fatalf("asked the CLI %d times", checks)
	}
}

func TestPlanCommands(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"accounts subscription connect claude-code --start": `{"status":"pending","session_token":"s1","authorization_url":"https://claude.ai/oauth","input":"code"}`}}
	srv, opened, web := start(t, cli)

	call(t, srv, web, "POST", "/api/plans/limits", `{}`)
	if !cli.ran("accounts limits") {
		t.Fatal(cli.calls)
	}
	_, body := call(t, srv, web, "POST", "/api/plans/connect", `{"alias":"claude-code","provider":"anthropic_claude_code"}`)
	if !strings.Contains(body, `"session_token":"s1"`) || len(*opened) != 1 || (*opened)[0] != "https://claude.ai/oauth" {
		t.Fatalf("connect: %s %v", body, *opened)
	}
	call(t, srv, web, "POST", "/api/plans/connect", `{"alias":"codex","provider":"openai_codex"}`)
	if !cli.ran("accounts subscription connect codex --start --sign-in chatgpt") {
		t.Fatalf("codex: %v", cli.calls)
	}
	call(t, srv, web, "POST", "/api/plans/finish", `{"alias":"claude-code","session":"s1","code":"abc"}`)
	if !cli.ran("accounts subscription connect claude-code --session s1 --code abc") {
		t.Fatalf("finish: %v", cli.calls)
	}
	call(t, srv, web, "POST", "/api/plans/open", `{}`)
	if len(*opened) != 2 {
		t.Fatalf("open again: %v", *opened)
	}
	call(t, srv, web, "POST", "/api/plans/disconnect", `{"name":"OPENAI_CODEX_OAUTH_TOKEN"}`)
	if !cli.ran("accounts subscription disconnect OPENAI_CODEX_OAUTH_TOKEN") {
		t.Fatalf("disconnect: %v", cli.calls)
	}
}

func TestOnlyHTTPSPagesOpenInTheBrowser(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"accounts subscription connect x --start": `{"authorization_url":"file:///C:/Windows/System32/calc.exe"}`}}
	srv, opened, web := start(t, cli)
	call(t, srv, web, "POST", "/api/plans/connect", `{"alias":"x"}`)
	if len(*opened) != 0 {
		t.Fatalf("opened %v", *opened)
	}
}

func TestCLIErrorsReachTheWindow(t *testing.T) {
	srv, _, web := start(t, &fakeCLI{fail: map[string]string{"accounts subscription disconnect": "Not connected."}})
	code, body := call(t, srv, web, "POST", "/api/plans/disconnect", `{"name":"X"}`)
	if code != http.StatusBadGateway || !strings.Contains(body, "Not connected.") {
		t.Fatalf("%d %s", code, body)
	}
}

func TestSignInPairsOnlyWithItsOwnState(t *testing.T) {
	cli := &fakeCLI{}
	srv, opened, web := start(t, cli)
	paired := make(chan struct{}, 1)
	srv.onPaired = func() { paired <- struct{}{} }

	call(t, srv, web, "POST", "/api/account/sign-in", `{}`)
	if len(*opened) != 1 || !strings.HasPrefix((*opened)[0], "https://routing.dari.dev/v1/link/devices/connect?state=") {
		t.Fatalf("sign in opened %v", *opened)
	}
	state := srv.state

	// A link with another state, or none, waits for a click.
	srv.receive(pairLink{code: "K7Q-4XP", state: "other"})
	if srv.pair == nil || cli.ran("link pair") {
		t.Fatalf("a foreign link paired: %v", cli.calls)
	}
	call(t, srv, web, "POST", "/api/account/dismiss", `{}`)
	if srv.pair != nil {
		t.Fatal("dismiss kept the link")
	}

	srv.receive(pairLink{code: "K7Q-4XP", url: "https://routing.dari.dev", state: state})
	select {
	case <-paired:
	case <-time.After(2 * time.Second):
		t.Fatal("not paired")
	}
	if !cli.ran("link pair --url https://routing.dari.dev -- K7Q-4XP") {
		t.Fatalf("pair: %v", cli.calls)
	}
	// The page that paired it offers Open Dari, which sends the code again:
	// it is spent, so there is nothing to ask and nothing to fail.
	srv.receive(pairLink{code: "K7Q-4XP", url: "https://routing.dari.dev"})
	if srv.pair != nil {
		t.Fatal("the code just used asks to pair again")
	}
	// The state is used up.
	srv.receive(pairLink{code: "AGAIN1", state: state})
	if srv.pair == nil {
		t.Fatal("a used state paired again")
	}
	call(t, srv, web, "POST", "/api/account/pair", `{}`)
	deadline := time.Now().Add(2 * time.Second)
	for !cli.ran("link pair --url https://routing.dari.dev -- AGAIN1") {
		if time.Now().After(deadline) {
			t.Fatalf("confirm: %v", cli.calls)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestOpenDariWhilePairingDoesNotAskAgain(t *testing.T) {
	cli := &fakeCLI{hold: make(chan struct{})}
	srv, _, web := start(t, cli)
	paired := make(chan struct{}, 1)
	srv.onPaired = func() { paired <- struct{}{} }

	call(t, srv, web, "POST", "/api/account/sign-in", `{}`)
	srv.receive(pairLink{code: "K7Q-4XP", state: srv.state})
	// Open Dari sends the same code while link pair is still running.
	srv.receive(pairLink{code: "K7Q-4XP"})
	close(cli.hold)
	select {
	case <-paired:
	case <-time.After(2 * time.Second):
		t.Fatal("not paired")
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if srv.pair != nil {
		t.Fatal("the code being redeemed asks to pair again")
	}
}

func TestPairingFailureIsShown(t *testing.T) {
	cli := &fakeCLI{fail: map[string]string{"link pair": "That code is expired."}}
	srv, _, web := start(t, cli)
	srv.receive(pairLink{code: "OLD-111"})
	call(t, srv, web, "POST", "/api/account/pair", `{}`)
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, body := call(t, srv, web, "GET", "/api/status", "")
		if strings.Contains(body, "That code is expired.") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("status: %s", body)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestPairingSuccessClearsTheOldFailure(t *testing.T) {
	cli := &fakeCLI{fail: map[string]string{"link pair": "That code is expired."}}
	srv, _, web := start(t, cli)
	paired := make(chan struct{}, 1)
	srv.onPaired = func() { paired <- struct{}{} }
	srv.receive(pairLink{code: "OLD-111"})
	call(t, srv, web, "POST", "/api/account/pair", `{}`)
	for {
		srv.mu.Lock()
		failed := srv.failure != ""
		srv.mu.Unlock()
		if failed {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	delete(cli.fail, "link pair")
	srv.receive(pairLink{code: "NEW-222"})
	call(t, srv, web, "POST", "/api/account/pair", `{}`)
	select {
	case <-paired:
	case <-time.After(2 * time.Second):
		t.Fatal("not paired")
	}
	if _, body := call(t, srv, web, "GET", "/api/status", ""); strings.Contains(body, "sign_in_error") {
		t.Fatalf("status kept the failure: %s", body)
	}
}

// A link this app did not ask for waits for a click, and the window says
// whose account it would pair with: any page can open one with its own code.
func TestAWaitingPairLinkNamesItsAccount(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":false}`}}
	srv, _, _ := start(t, cli)
	asked := make(chan string, 1)
	srv.account = func(_ context.Context, base, code string) string {
		asked <- base + " " + code
		return "someone@example.com"
	}
	named := make(chan struct{}, 1)
	srv.onChange = func() { named <- struct{}{} }
	srv.receive(pairLink{code: "K7Q-4XP"})
	select {
	case <-named:
	case <-time.After(2 * time.Second):
		t.Fatal("the account was never named")
	}
	if got := <-asked; got != "https://routing.dari.dev K7Q-4XP" {
		t.Fatalf("asked %q", got)
	}
	out, err := srv.status(httptest.NewRequest(http.MethodGet, "/api/status", nil))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(out.(map[string]json.RawMessage)["pair"]); got != `{"account":"someone@example.com","code":"K7Q-4XP"}` {
		t.Fatalf("pair = %s", got)
	}
	if cli.ran("link pair") {
		t.Fatal("paired without a click")
	}
}

// The browser did not hand its link over: the user types the code the page shows.
func TestATypedCodePairs(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":false}`}}
	srv, _, web := start(t, cli)
	if status, _ := call(t, srv, web, http.MethodPost, "/api/account/pair-code", `{"code":"--help"}`); status == http.StatusOK {
		t.Fatal("took an option for a code")
	}
	if status, body := call(t, srv, web, http.MethodPost, "/api/account/pair-code", `{"code":" k7q-4xp "}`); status != http.StatusOK {
		t.Fatalf("%d %s", status, body)
	}
	for deadline := time.Now().Add(2 * time.Second); !cli.ran("link pair --url https://routing.dari.dev -- K7Q-4XP"); {
		if time.Now().After(deadline) {
			t.Fatal("never paired")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Quit ends a pairing under way, which would start the gateway after the
// stop that Quit runs, and takes no new one.
func TestQuitEndsAPairingUnderWay(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":false}`}, hold: make(chan struct{})}
	srv, _, _ := start(t, cli)
	if err := srv.pairWith(pairLink{code: "K7Q-4XP"}); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	srv.quit()
	srv.mu.Lock()
	working := srv.signIn
	srv.mu.Unlock()
	if working != "" || time.Since(began) > 3*time.Second {
		t.Fatalf("pairing still %q after %s", working, time.Since(began))
	}
	if err := srv.pairWith(pairLink{code: "AGAIN1"}); err == nil {
		t.Fatal("paired while quitting")
	}
	// A typed code and a link's are one code, however either is spelled.
	if link, ok := parsePairLink("dari://pair?code=k7q-4xp"); !ok || link.code != "K7Q-4XP" {
		t.Fatalf("%+v", link)
	}
}

func TestPairLinks(t *testing.T) {
	link, ok := parsePairLink("dari://pair?code=K7Q-4XP&url=https%3A%2F%2Frouting.dari.dev&state=abc")
	if !ok || link.code != "K7Q-4XP" || link.url != "https://routing.dari.dev" || link.state != "abc" {
		t.Fatalf("%+v %v", link, ok)
	}
	// Only Dari's own hosts, over https: any page can open a dari:// link.
	for _, base := range []string{"https://evil.example", "http://routing.dari.dev", "https://dari.dev.evil.example", "https://notdari.dev"} {
		link, ok := parsePairLink("dari://pair?code=K7Q&url=" + base)
		if !ok || link.url != "" {
			t.Fatalf("%s: %+v", base, link)
		}
	}
	// A code is letters, digits and dashes: never something the CLI reads as an option.
	for _, bad := range []string{"https://dari.dev/pair?code=K7Q", "dari://other?code=K7Q", "dari://pair", "dari://pair?code=", "dari://pair?code=--help", "dari://pair?code=K7Q%20--url"} {
		if _, ok := parsePairLink(bad); ok {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestTendStartsAStoppedGatewayOnce(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":true,"gateway":"stopped","relay":"off"}`}}
	cli.fail = map[string]string{"gateway start": "no room on the disk"}
	srv, _, _ := start(t, cli)
	done := make(chan struct{}, 1)
	srv.onChange = func() { done <- struct{}{} }
	// Pairing starts the gateway itself: tend leaves it alone meanwhile.
	srv.signIn = "working"
	_, _ = srv.tend(context.Background())
	if cli.ran("gateway start") {
		t.Fatal("started the gateway while pairing was")
	}
	srv.signIn = ""
	if _, err := srv.tend(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the gateway was never started")
	}
	for range 3 {
		if _, err := srv.tend(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	count := 0
	cli.mu.Lock()
	for _, call := range cli.calls {
		if call == "gateway start" {
			count++
		}
	}
	cli.mu.Unlock()
	if count != 1 {
		t.Fatalf("gateway start ran %d times", count)
	}
	// Why it did not start reaches the window.
	out, err := srv.status(httptest.NewRequest(http.MethodGet, "/api/status", nil))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(out.(map[string]json.RawMessage)["gateway_error"]); !strings.Contains(got, "no room on the disk") {
		t.Fatalf("gateway_error = %s", got)
	}
	// Set up from the CLI or the app, it opens at login: asked once.
	if !srv.atLogin {
		t.Fatal("not set to open at login")
	}
	// Nothing to start on a computer that is not set up.
	cli = &fakeCLI{out: map[string]string{"link status": `{"paired":false,"signed_in":false,"gateway":"stopped"}`}}
	srv, _, _ = start(t, cli)
	_, _ = srv.tend(context.Background())
	if cli.ran("gateway start") {
		t.Fatal("started the gateway of a computer that is not set up")
	}
}

// A gateway an older Dari left running is started once when the app opens,
// which is what updates it, and then left alone.
func TestTendStartsARunningGatewayOnceEachRun(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":true,"gateway":"running","relay":"connected"}`}}
	srv, _, _ := start(t, cli)
	done := make(chan struct{}, 1)
	srv.onChange = func() { done <- struct{}{} }
	_, _ = srv.tend(context.Background())
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the running gateway was never started")
	}
	for range 3 {
		_, _ = srv.tend(context.Background())
	}
	time.Sleep(50 * time.Millisecond)
	count := 0
	cli.mu.Lock()
	for _, call := range cli.calls {
		if call == "gateway start" {
			count++
		}
	}
	cli.mu.Unlock()
	if count != 1 {
		t.Fatalf("gateway start ran %d times", count)
	}
}

func TestFailedUpdateOfARunningGatewayKeepsItsError(t *testing.T) {
	cli := &fakeCLI{
		out:  map[string]string{"link status": `{"paired":true,"gateway":"running","relay":"connected"}`},
		fail: map[string]string{"gateway start": "download failed"},
	}
	srv, _, _ := start(t, cli)
	done := make(chan struct{}, 1)
	srv.onChange = func() { done <- struct{}{} }
	_, _ = srv.tend(context.Background())
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the running gateway was never started")
	}
	_, _ = srv.tend(context.Background())
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if srv.checked || srv.stopped == "" {
		t.Fatalf("a failed update was forgotten: checked=%v stopped=%q", srv.checked, srv.stopped)
	}
}

func TestStatusStates(t *testing.T) {
	cases := []struct {
		status linkStatus
		state  linkState
	}{
		{linkStatus{Paused: true, Gateway: "running", Relay: "connected"}, statePaused},
		{linkStatus{Gateway: "stopped", Relay: "connected"}, stateOff},
		{linkStatus{Gateway: "running", Relay: "connected"}, stateOnline},
		{linkStatus{Gateway: "running", Relay: "connecting"}, stateConnecting},
		{linkStatus{Gateway: "running", Relay: "off"}, stateOff},
	}
	for _, c := range cases {
		if got := c.status.state(); got != c.state {
			t.Errorf("%+v: %v, want %v", c.status, got, c.state)
		}
	}
	if !(linkStatus{Paired: true, Relay: "refused"}).needsSignIn() || (linkStatus{SignedIn: true}).needsSignIn() || !(linkStatus{}).needsSignIn() {
		t.Error("needsSignIn")
	}
	if got := planTitle("openai_codex", "", "ada@example.com"); got != "ChatGPT · ada@example.com" {
		t.Error(got)
	}
	if got := planTitle("future_kind", "", ""); got != "Future Kind" {
		t.Error(got)
	}
}

func TestFriendlyErrors(t *testing.T) {
	if got := friendly("noise\nError: could not reach dari\n", nil); got != "Could not reach dari." {
		t.Error(got)
	}
	if got := friendly("", io.EOF); got != "EOF." {
		t.Error(got)
	}
}

func TestPairingWaitsOutAGatewayStart(t *testing.T) {
	cli := &fakeCLI{}
	srv, _, _ := start(t, cli)
	srv.mu.Lock()
	srv.starting = true
	srv.mu.Unlock()

	err := srv.pairWith(pairLink{code: "K7Q-4XP"})
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if err == nil || cli.ran("link pair") || srv.pair == nil || srv.failure != "" || srv.signIn != "" {
		t.Fatalf("pairing ran beside a start: pair=%v failure=%q calls=%v", srv.pair, srv.failure, cli.calls)
	}
}

func TestQuitStopsTendingTheGateway(t *testing.T) {
	cli := &fakeCLI{out: map[string]string{"link status": `{"paired":true,"gateway":"stopped","relay":"off"}`}}
	srv, _, _ := start(t, cli)
	srv.mu.Lock()
	srv.quitting = true
	srv.mu.Unlock()
	_, _ = srv.tend(context.Background())
	time.Sleep(50 * time.Millisecond)
	if cli.ran("gateway start") {
		t.Fatalf("the gateway was started after Quit: %v", cli.calls)
	}
}

func TestAutoUpdateExitsOnlyAfterHandoff(t *testing.T) {
	for _, tc := range []struct {
		name, output  string
		busy, updated bool
	}{
		{"active sign-in", "", true, false},
		{"still current", `{"updated":false}`, false, false},
		{"invalid result", "", false, false},
		{"relaunch", `{"updated":true}`, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cli := &fakeCLI{out: map[string]string{"update --auto": tc.output}}
			s := newServer(cli.run, nil)
			defer s.stopWork()
			s.canUpdate = func() bool { return true }
			called := false
			s.onUpdated = func() bool { called = true; return true }
			if tc.busy {
				s.signIn = "waiting"
			}
			if s.updateIdle() != tc.updated || called != tc.updated || s.quitting != tc.updated || s.updating {
				t.Fatal("incorrect handoff")
			}
			if cli.ran("update --auto") == tc.busy {
				t.Fatal("incorrect update attempt")
			}
		})
	}
}

func TestQuitDuringUpdateDoesNotReopenTray(t *testing.T) {
	var s *server
	s = newServer(func(context.Context, ...string) ([]byte, error) {
		s.quit()
		return []byte(`{"updated":true}`), nil
	}, nil)
	defer s.stopWork()
	s.canUpdate = func() bool { return true }
	s.onUpdated = func() bool { t.Fatal("reopened after Quit"); return false }
	if s.updateIdle() || !s.quitting || s.updating {
		t.Fatal("expected the tray to stay closed")
	}
}

func TestTrayDefersRelaunchWhileWindowIsOpen(t *testing.T) {
	t.Setenv("CI", "")
	idle := true
	s := newServer(func(context.Context, ...string) ([]byte, error) {
		idle = false
		return []byte(`{"updated":true}`), nil
	}, nil)
	defer s.stopWork()
	s.canUpdate = func() bool { return idle }
	s.onUpdated = func() bool { return true }
	if !s.updateIdle() || s.quitting || !s.pendingRelaunch {
		t.Fatal("interrupted active window")
	}
	idle = true
	s.mu.Lock()
	defer s.mu.Unlock()
	s.relaunchWhenIdle()
	if !s.quitting || s.pendingRelaunch {
		t.Fatal("tray did not relaunch when idle")
	}
}

func TestWindowsSetupLaunch(t *testing.T) {
	srv, _, web := start(t, &fakeCLI{})
	var opened []string
	srv.setup = func(name string) error { opened = append(opened, name); return nil }
	for _, name := range []string{"openclaw", "pi", "--help", "codex & date"} {
		status, _ := call(t, srv, web, "POST", "/api/setup", `{"agent":"`+name+`"}`)
		if (status == 200) != (name == "openclaw" || name == "pi") {
			t.Fatal(name, status)
		}
	}
	if strings.Join(opened, ",") != "openclaw,pi" {
		t.Fatal(opened)
	}
}

func TestCLIUpdateWaitsForIdleTray(t *testing.T) {
	for _, name := range []string{"CI", "DARI_CLI_VERSION", "DARI_DISABLE_UPDATE_CHECK", "DARI_NO_UPDATE_CHECK"} {
		t.Setenv(name, "")
	}
	cli := &fakeCLI{out: map[string]string{"update --auto": `{"updated":true}`}}
	srv, _, web := start(t, cli)
	idle := false
	srv.canUpdate = func() bool { return idle }
	relaunched := make(chan struct{})
	srv.onUpdated = func() bool { close(relaunched); return true }
	srv.newerRead = time.Now()
	if code, _ := call(t, srv, web, "POST", "/api/update/request", "{}"); code != 200 {
		t.Fatal(code)
	}
	srv.mu.Lock()
	srv.lookForNewer()
	if !srv.pendingUpdate || cli.ran("update --auto") {
		srv.mu.Unlock()
		t.Fatal("did not wait for idle")
	}
	idle = true
	srv.lookForNewer()
	srv.mu.Unlock()
	select {
	case <-relaunched:
	case <-time.After(2 * time.Second):
		t.Fatal("tray failed to relaunch")
	}
}
