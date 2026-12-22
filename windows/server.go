package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/mupt-ai/dari/internal/selfupdate"

	"github.com/mupt-ai/dari/internal/cli"
)

//go:embed ui
var uiFiles embed.FS

// defaultLinkURL is where "Sign In" goes: Dari Link, or `DARI_LINK_URL` for a
// dev or local Dari.
func defaultLinkURL() string {
	if base := os.Getenv("DARI_LINK_URL"); base != "" {
		return base
	}
	return "https://routing.dari.dev"
}

// runner runs `dari args…` and returns its standard output.
type runner func(ctx context.Context, args ...string) ([]byte, error)

// execRunner runs the dari CLI at path. Its last line of standard error is the
// error, as Dari for Mac shows it.
func execRunner(path string) runner {
	return func(ctx context.Context, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, path, args...)
		hide(cmd)
		var stderr strings.Builder
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, errors.New(friendly(stderr.String(), err))
		}
		return out, nil
	}
}

// friendly is the CLI's error as a sentence.
func friendly(stderr string, fallback error) string {
	lines := strings.Split(strings.TrimSpace(stderr), "\n")
	text := strings.TrimSpace(strings.TrimPrefix(lines[len(lines)-1], "Error: "))
	if text == "" {
		text = "Dari stopped unexpectedly"
		if fallback != nil {
			text = fallback.Error()
		}
	}
	text = strings.ToUpper(text[:1]) + text[1:]
	if !strings.HasSuffix(text, ".") {
		text += "."
	}
	return text
}

// server is what the Dari window talks to: a loopback web server that shows
// the page and runs the CLI for it. Nothing but the window and the app itself
// can use it: each request carries the token this run made up, from a Host
// that is the server's own.
type server struct {
	setup    func(string) error
	run      runner
	open     func(url string) error                              // opens a page in the user's browser
	account  func(ctx context.Context, base, code string) string // whose account a pairing code is
	linkURL  string
	token    string
	host     string
	onChange func() // something changed: the tray reads the status again
	onShow   func() // show the Dari window
	onPaired func() // this computer was paired: it should open at login

	mu       sync.Mutex
	signIn   string // "", "waiting", or "working": signing in to Dari
	state    string // what "Sign In" sent, which the pairing link must carry
	pair     *pairLink
	paired   string          // the code this run last paired with, which is spent
	pairing  string          // the code being redeemed now
	tickets  map[string]bool // window addresses handed out and not yet opened
	authURL  string          // the page the plan sign-in in progress opened
	failure  string          // why the last sign-in did not finish
	started  time.Time       // when the last try at starting the gateway ended
	starting bool            // a try is running
	quitting bool            // Quit was chosen: the gateway is not started again
	work     context.Context // ends at Quit: what starts the gateway runs under it
	stopWork context.CancelFunc
	stopped  string // why the last try did not start it
	checked  bool   // a try has worked since the app opened
	atLogin  bool   // this computer is set to open at login

	canUpdate       func() bool
	onUpdated       func() bool
	updating        bool
	pendingUpdate   bool      // The window or first start was busy when a release appeared.
	pendingRelaunch bool      // The window opened while we were downloading.
	newer           string    // a release newer than this app, such as "1.0.412"; "" when there is none
	newerRead       time.Time // when it was last looked up
}

func newServer(run runner, open func(string) error) *server {
	work, stopWork := context.WithCancel(context.Background())
	return &server{run: run, open: open, account: pairingAccount, work: work, stopWork: stopWork, linkURL: defaultLinkURL(), token: randomText(),
		onChange: func() {}, onShow: func() {}, onPaired: func() {}}
}

// listen serves on a loopback port of the system's choosing.
func (s *server) listen() error {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	s.host = listener.Addr().String()
	go func() { _ = http.Serve(listener, s.handler()) }()
	return nil
}

// windowURL is what the Dari window opens. It carries a ticket that works
// once: the first load trades it for the token in a cookie, so what is left
// in the browser's command line and history opens nothing.
func (s *server) windowURL() string {
	ticket := randomText()
	s.mu.Lock()
	if s.tickets == nil {
		s.tickets = map[string]bool{}
	}
	s.tickets[ticket] = true
	s.mu.Unlock()
	return "http://" + s.host + "/?t=" + ticket
}

// redeem uses a ticket up, and reports whether it was one.
func (s *server) redeem(ticket string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	ok := s.tickets[ticket]
	delete(s.tickets, ticket)
	return ok
}

func randomText() string {
	var bytes [24]byte
	_, _ = rand.Read(bytes[:])
	return base64.RawURLEncoding.EncodeToString(bytes[:])
}

func (s *server) handler() http.Handler {
	ui, _ := fs.Sub(uiFiles, "ui")
	files := http.FileServer(http.FS(ui))
	mux := http.NewServeMux()
	mux.Handle("/", files)
	post := func(path string, handle func(*http.Request) (any, error)) {
		mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
			// A page on another site cannot send JSON without a preflight.
			if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
				http.Error(w, "expected JSON", http.StatusUnsupportedMediaType)
				return
			}
			reply(w, r, handle)
		})
	}
	mux.HandleFunc("GET /api/status", func(w http.ResponseWriter, r *http.Request) { reply(w, r, s.status) })
	mux.HandleFunc("GET /api/agents", func(w http.ResponseWriter, r *http.Request) {
		reply(w, r, func(*http.Request) (any, error) { return cli.AgentNames(), nil })
	})
	post("/api/setup", func(r *http.Request) (any, error) {
		var body struct{ Agent string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		if !slices.Contains(cli.AgentNames(), body.Agent) || s.setup == nil {
			return nil, errors.New("Unknown coding agent")
		}
		return struct{}{}, s.setup(body.Agent)
	})
	post("/api/plans/limits", func(r *http.Request) (any, error) {
		_, err := s.run(r.Context(), "accounts", "limits")
		return struct{}{}, err
	})
	post("/api/plans/connect", s.connect)
	post("/api/plans/finish", s.finish)
	post("/api/plans/open", s.openPlanPage)
	post("/api/plans/disconnect", s.disconnect)
	post("/api/account/sign-in", s.startSignIn)
	post("/api/account/cancel", s.cancelSignIn)
	post("/api/account/sign-out", s.signOut)
	post("/api/account/pair", s.confirmPair)
	post("/api/account/dismiss", s.dismissPair)
	post("/api/account/pair-code", s.pairTyped)
	// The window's banner was closed: what it said is not said again.
	post("/api/error/dismiss", func(*http.Request) (any, error) {
		s.mu.Lock()
		s.failure, s.stopped = "", ""
		s.mu.Unlock()
		return struct{}{}, nil
	})
	post("/api/update/request", func(*http.Request) (any, error) { s.requestUpdate(); return struct{}{}, nil })
	post("/api/update/open", func(*http.Request) (any, error) { return struct{}{}, s.open(downloadURL) })
	// From another run of the app: the user opened it again, or a dari://pair link.
	post("/api/show", func(*http.Request) (any, error) { s.onShow(); return struct{}{}, nil })
	post("/api/pair-link", func(r *http.Request) (any, error) {
		var body struct{ URL string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		link, ok := parsePairLink(body.URL)
		if !ok {
			return nil, errors.New("That is not a Dari pairing link.")
		}
		s.onShow()
		s.receive(link)
		return struct{}{}, nil
	})
	return s.guard(mux)
}

// guard lets in only requests that carry the token and name the server's own
// address, which keeps other sites, and DNS names pointed here, out.
func (s *server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.host {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if given := r.URL.Query().Get("t"); given != "" && r.Method == http.MethodGet && s.redeem(given) {
			http.SetCookie(w, &http.Cookie{Name: "dari", Value: s.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		given := r.Header.Get("X-Dari-Token")
		if cookie, err := r.Cookie("dari"); err == nil && given == "" {
			given = cookie.Value
		}
		if !s.valid(given) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func (s *server) valid(given string) bool {
	return subtle.ConstantTimeCompare([]byte(given), []byte(s.token)) == 1
}

func reply(w http.ResponseWriter, r *http.Request, handle func(*http.Request) (any, error)) {
	out, err := handle(r)
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		out = map[string]string{"error": err.Error()}
	}
	_ = json.NewEncoder(w).Encode(out)
}

// MARK: Status

// status is what `dari link status --json` says, as is, with how far a
// sign-in to Dari has got and a pairing link waiting for a click.
func (s *server) status(r *http.Request) (any, error) {
	out, err := s.run(r.Context(), "link", "status", "--json")
	if err != nil {
		return nil, err
	}
	fields := map[string]json.RawMessage{}
	if err := json.Unmarshal(out, &fields); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lookForNewer()
	if s.newer != "" {
		fields["update"], _ = json.Marshal(s.newer)
	}
	fields["sign_in"], _ = json.Marshal(s.signIn)
	if s.starting || s.signIn == "working" {
		fields["gateway_starting"] = json.RawMessage("true")
	} else if s.stopped != "" {
		fields["gateway_error"], _ = json.Marshal(s.stopped)
	}
	if s.failure != "" {
		fields["sign_in_error"], _ = json.Marshal(s.failure)
	}
	if s.pair != nil {
		fields["pair"], _ = json.Marshal(map[string]string{"code": s.pair.code, "account": s.pair.account})
	}
	return fields, nil
}

// MARK: Plans

// connect starts a plan's sign-in. Sign in with ChatGPT returns to this
// computer, so its call lasts until the browser comes back, connected: when
// the window abandons the request, the command stops.
func (s *server) connect(r *http.Request) (any, error) {
	var body struct{ Alias, Provider string }
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return nil, err
	}
	args := []string{"accounts", "subscription", "connect", body.Alias, "--start"}
	if body.Provider == "openai_codex" {
		args = append(args, "--sign-in", "chatgpt")
	}
	out, err := s.run(r.Context(), args...)
	if err != nil {
		return nil, err
	}
	var started struct {
		AuthorizationURL string `json:"authorization_url"`
	}
	if err := json.Unmarshal(out, &started); err != nil {
		return nil, err
	}
	if page := webURL(started.AuthorizationURL); page != "" {
		s.mu.Lock()
		s.authURL = page
		s.mu.Unlock()
		_ = s.open(page)
	}
	return json.RawMessage(out), nil
}

// finish asks whether a started sign-in has finished, handing over what its
// page gave.
func (s *server) finish(r *http.Request) (any, error) {
	var body struct{ Alias, Session, Code string }
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return nil, err
	}
	args := []string{"accounts", "subscription", "connect", body.Alias, "--session", body.Session}
	if body.Code != "" {
		args = append(args, "--code", body.Code)
	}
	out, err := s.run(r.Context(), args...)
	if err != nil {
		return nil, err
	}
	s.onChange()
	return json.RawMessage(out), nil
}

func (s *server) openPlanPage(*http.Request) (any, error) {
	s.mu.Lock()
	page := s.authURL
	s.mu.Unlock()
	if page == "" {
		return struct{}{}, nil
	}
	return struct{}{}, s.open(page)
}

func (s *server) disconnect(r *http.Request) (any, error) {
	var body struct{ Name string }
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return nil, err
	}
	if body.Name == "" {
		return nil, errors.New("Choose a plan to remove.")
	}
	if _, err := s.run(r.Context(), "accounts", "subscription", "disconnect", body.Name); err != nil {
		return nil, err
	}
	s.onChange()
	return struct{}{}, nil
}

// webURL is `page` if it is an https page the browser can open, else "".
func webURL(page string) string {
	parsed, err := url.Parse(page)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return ""
	}
	return parsed.String()
}

// MARK: A newer Dari

// A manual download stays available when automatic installation is off,
// unavailable or couldn't finish.
const downloadURL = "https://dari.dev/download/windows"

// A CLI request uses the same idle checks and signed bundle as a scheduled one.
func (s *server) requestUpdate() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.updating && !s.pendingRelaunch && !s.quitting {
		s.pendingUpdate = true
	}
}

// lookForNewer asks, once in a while, whether a newer Dari is out. The window
// and the tray both ask, so the tray knows with the window closed. Call it
// holding mu.
func (s *server) lookForNewer() {
	if selfupdate.ChecksDisabled() || s.quitting {
		return
	}
	if s.pendingRelaunch {
		s.relaunchWhenIdle()
		return
	}
	if s.pendingUpdate && s.idleForUpdate() {
		s.pendingUpdate = false
		go s.updateIdle()
		return
	}
	if time.Since(s.newerRead) > selfupdate.CheckInterval {
		s.newerRead = time.Now()
		go s.readNewer()
	}
}

// newerVersion is the release newer than this app, "" when there is none known.
func (s *server) newerVersion() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.newer
}

// readNewer asks the CLI, which is this app's version, whether a newer
// release is out. A failed look is no news, and the next one is hours away.
func (s *server) readNewer() {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	out, err := s.run(ctx, "update", "--check")
	var check struct {
		Latest    string `json:"latest_version"`
		Available bool   `json:"update_available"`
	}
	if err != nil || json.Unmarshal(out, &check) != nil {
		// The signed feed remains available when the releases API is rate limited.
		s.updateIdle()
		return
	}
	newer := ""
	if check.Available {
		if s.updateIdle() {
			return
		}
		newer = strings.TrimPrefix(check.Latest, "v")
	}
	s.mu.Lock()
	changed := s.newer != newer
	s.newer = newer
	s.mu.Unlock()
	if changed {
		s.onChange()
	}
}

// Don't interrupt pairing, replacing the gateway on first start, or a
// user working in the window. Check again after the download. An explicit
// Quit during an update must never bring the tray back.
func (s *server) idleForUpdate() bool {
	return s.canUpdate != nil && !s.quitting && !s.starting && !s.updating &&
		s.signIn != "working" && s.signIn != "waiting" && s.pair == nil && s.pairing == "" && s.canUpdate()
}

func (s *server) updateIdle() bool {
	s.mu.Lock()
	if !s.idleForUpdate() {
		s.pendingUpdate = s.canUpdate != nil && !s.quitting && !s.updating
		s.mu.Unlock()
		return false
	}
	s.pendingUpdate = false
	s.updating = true
	s.mu.Unlock()
	// Do not cancel a file swap if the window closes during the download.
	out, err := s.run(context.Background(), "update", "--auto")
	var result struct {
		Updated bool `json:"updated"`
	}
	applied := err == nil && json.Unmarshal(out, &result) == nil && result.Updated
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updating = false
	if !applied || s.quitting {
		return false
	}
	s.newer = ""
	s.pendingRelaunch = true
	s.relaunchWhenIdle()
	return true
}

// Only the tray that requested the update can relaunch it. Call holding mu.
func (s *server) relaunchWhenIdle() {
	if s.idleForUpdate() {
		s.pendingRelaunch = false
		s.quitting = s.onUpdated()
	}
}

// MARK: The Dari account

// startSignIn sends the browser to Dari Link, which signs the user in and
// hands this computer a pairing link with the state sent here.
func (s *server) startSignIn(*http.Request) (any, error) {
	s.mu.Lock()
	if s.state == "" {
		s.state = randomText()
	}
	s.signIn, s.failure = "waiting", ""
	page := signInURL(s.linkURL, s.state)
	s.mu.Unlock()
	return struct{}{}, s.open(page)
}

func (s *server) cancelSignIn(*http.Request) (any, error) {
	s.mu.Lock()
	s.signIn, s.state = "", ""
	s.mu.Unlock()
	return struct{}{}, nil
}

func (s *server) signOut(r *http.Request) (any, error) {
	if _, err := s.run(r.Context(), "link", "unpair"); err != nil {
		return nil, err
	}
	s.onChange()
	return struct{}{}, nil
}

// receive handles a dari://pair link. One carrying the state "Sign In" sent
// pairs at once; any other, such as the Dari Link popup's, waits in the window
// for a click, so no web page can pair this computer on its own.
func (s *server) receive(link pairLink) {
	s.mu.Lock()
	if link.state != "" && link.state == s.state && s.signIn == "waiting" {
		s.state = ""
		s.mu.Unlock()
		if err := s.pairWith(link); err != nil {
			s.mu.Lock()
			s.failure = err.Error()
			s.mu.Unlock()
		}
		return
	}
	// The page that just paired this computer also offers Open Dari, which
	// sends its code again: that code is spent, and there is nothing to ask.
	if link.code == s.paired || link.code == s.pairing {
		s.mu.Unlock()
		return
	}
	s.pair, s.failure = &link, ""
	s.mu.Unlock()
	go s.nameAccount(link)
}

// nameAccount asks Dari whose account a waiting code is, so the window can
// say who would get to use this computer: any page can open a pairing link,
// with a code from an account of its own. A Dari that does not answer leaves
// the window asking without the name.
func (s *server) nameAccount(link pairLink) {
	base := link.url
	if base == "" {
		base = s.linkURL
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	account := s.account(ctx, base, link.code)
	if account == "" {
		return
	}
	s.mu.Lock()
	known := s.pair != nil && s.pair.code == link.code
	if known {
		s.pair.account = account
	}
	s.mu.Unlock()
	if known {
		s.onChange()
	}
}

// pairingAccount asks the Dari at base whose account code is: "" when it
// does not say.
func pairingAccount(ctx context.Context, base, code string) string {
	body, _ := json.Marshal(map[string]string{"code": code})
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(base, "/")+"/v1/link/devices/pair/account", bytes.NewReader(body))
	if err != nil {
		return ""
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return ""
	}
	defer response.Body.Close()
	var named struct {
		User struct {
			Email string `json:"email"`
		} `json:"user"`
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&named) != nil {
		return ""
	}
	return named.User.Email
}

func (s *server) confirmPair(*http.Request) (any, error) {
	s.mu.Lock()
	link := s.pair
	s.pair = nil
	s.mu.Unlock()
	if link == nil {
		return struct{}{}, nil
	}
	return struct{}{}, s.pairWith(*link)
}

// pairTyped pairs with a code the user typed, the one the Dari Link page
// shows: for when the browser did not hand its link over. Typing it is the
// user's own doing, so there is nothing to ask.
func (s *server) pairTyped(r *http.Request) (any, error) {
	var body struct{ Code string }
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return nil, err
	}
	code := strings.ToUpper(strings.TrimSpace(body.Code))
	if !pairCode.MatchString(code) {
		return nil, errors.New("That is not a pairing code. Enter the code the Dari page shows, like K7Q-4XP.")
	}
	if err := s.pairWith(pairLink{code: code}); err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.state = ""
	s.mu.Unlock()
	return struct{}{}, nil
}

func (s *server) dismissPair(*http.Request) (any, error) {
	s.mu.Lock()
	s.pair, s.failure = nil, ""
	s.mu.Unlock()
	return struct{}{}, nil
}

// pairWith pairs this computer with Dari, then lets the window see it.
func (s *server) pairWith(link pairLink) error {
	s.mu.Lock()
	if s.quitting {
		s.mu.Unlock()
		return errors.New("Dari is quitting.")
	}
	if s.starting || s.signIn == "working" {
		// A start or another pairing is installing the same gateway file, and
		// a code left waiting behind it could expire: keep it to try again.
		s.pair = &link
		s.mu.Unlock()
		return errBusy
	}
	s.signIn, s.pairing = "working", link.code
	s.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(s.work, gatewayStartTime)
		defer cancel()
		base := link.url
		if base == "" {
			base = s.linkURL
		}
		// Always named: the CLI would otherwise take DARI_ROUTING_URL from the
		// environment, and redeem a code with a host that did not mint it.
		_, err := s.run(ctx, "link", "pair", "--url", base, "--", link.code)
		s.mu.Lock()
		s.signIn = ""
		if s.pairing == link.code {
			s.pairing = "" // a later redeem keeps its own guard
		}
		s.failure = ""
		if err != nil {
			s.failure = err.Error()
		} else {
			s.paired = link.code
			if s.pair != nil && s.pair.code == link.code {
				s.pair = nil
			}
		}
		s.mu.Unlock()
		if err == nil {
			s.onPaired()
		}
		s.onChange()
	}()
	return nil
}

var errBusy = errors.New("Dari is still setting up this computer. Try again in a few minutes.")

// MARK: Pairing links

// pairLink is a `dari://pair?code=…&url=…&state=…` link from Dari Link.
type pairLink struct {
	code, url, state string
	account          string // whose Dari account the code is, once Dari has said
}

// A pairing code as Dari makes them, such as K7Q-4XP: nothing the CLI could
// take for an option.
var pairCode = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{2,31}$`)

// parsePairLink reads a pairing link. Any page can open a dari:// link, so
// the host to pair with must be one of Dari's own, over https.
func parsePairLink(text string) (pairLink, bool) {
	parsed, err := url.Parse(text)
	if err != nil || parsed.Scheme != "dari" || parsed.Host != "pair" {
		return pairLink{}, false
	}
	query := parsed.Query()
	code := strings.TrimSpace(query.Get("code"))
	if !pairCode.MatchString(code) {
		return pairLink{}, false
	}
	// One spelling, so a code typed and the same code in a link are known as one.
	code = strings.ToUpper(code)
	link := pairLink{code: code, state: query.Get("state")}
	if base := query.Get("url"); isDari(base) {
		link.url = base
	}
	return link, true
}

// isDari is whether base is one of Dari's own services, over https.
func isDari(base string) bool {
	parsed, err := url.Parse(base)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" {
		return false
	}
	host := parsed.Hostname()
	return host == "dari.dev" || strings.HasSuffix(host, ".dari.dev")
}

// signInURL is where "Sign In" sends the browser: Dari Link on base, which
// signs the user in and hands this computer a pairing code with state.
func signInURL(base, state string) string {
	return strings.TrimSuffix(base, "/") + "/v1/link/devices/connect?" + url.Values{"state": {state}}.Encode()
}
