package auth

import (
	"bufio"
	"cmp"
	"context"
	_ "embed"
	"encoding/base64"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// CallbackResult is the data we extract from the OAuth redirect.
type CallbackResult struct {
	Code  string
	State string
	Error string
	// URL is the whole redirect, for a flow whose other parameters matter.
	URL string
}

// check rejects a redirect that carried neither a code nor an error.
func (res CallbackResult) check() (CallbackResult, error) {
	if res.Code == "" && res.Error == "" {
		return res, errors.New("browser callback did not include a code")
	}
	return res, nil
}

// callbackServer binds to 127.0.0.1 on an ephemeral port and blocks on a
// single GET /callback request. The returned redirect URL is what gets
// threaded into the Supabase authorize URL.
//
// Usage:
//
//	server, err := startCallbackServer()
//	// ... open browser with server.RedirectURL ...
//	result, err := server.Wait(ctx, 5*time.Minute)
//	server.Close()
type callbackServer struct {
	RedirectURL string

	srv    *http.Server
	result chan CallbackResult
	once   sync.Once
}

func startCallbackServer() (*callbackServer, error) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("bind local callback listener: %w", err)
	}
	addr := lis.Addr().(*net.TCPAddr)
	return serveCallback(lis, fmt.Sprintf("http://127.0.0.1:%d/callback", addr.Port), "Signed In To Dari"), nil
}

// CallbackListener receives one OAuth redirect on a loopback address another
// party chose, such as a provider's required redirect URI.
type CallbackListener struct{ *callbackServer }

// ListenCallback listens on redirectURL, an http URL on 127.0.0.1, for one
// redirect. The browser tab shows title once it lands.
func ListenCallback(redirectURL, title string) (*CallbackListener, error) {
	u, err := url.Parse(redirectURL)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" {
		return nil, fmt.Errorf("callback URL %q is not an http URL on 127.0.0.1", redirectURL)
	}
	lis, err := net.Listen("tcp", u.Host)
	if err != nil {
		return nil, fmt.Errorf("listen for the sign-in on %s: %w", u.Host, err)
	}
	return &CallbackListener{serveCallback(lis, redirectURL, title)}, nil
}

// serveCallback answers the redirect at redirectURL's path on lis.
func serveCallback(lis net.Listener, redirectURL, title string) *callbackServer {
	cb := &callbackServer{
		RedirectURL: redirectURL,
		result:      make(chan CallbackResult, 1),
	}
	base, _ := url.Parse(redirectURL)

	mux := http.NewServeMux()
	mux.HandleFunc(cmp.Or(base.Path, "/"), func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		landed := *base
		landed.RawQuery = r.URL.RawQuery
		res := CallbackResult{
			Code:  q.Get("code"),
			State: q.Get("state"),
			Error: cmp.Or(q.Get("error_description"), q.Get("error")),
			URL:   landed.String(),
		}
		status := http.StatusOK
		page := callbackPage{
			title:   title,
			message: "You can close this tab and return to your terminal.",
		}
		if res.Error != "" {
			status = http.StatusBadRequest
			page = callbackPage{title: "Sign-In Didn't Finish", message: res.Error, failed: true}
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(page.render()))

		cb.once.Do(func() { cb.result <- res })
	})
	if base.Path != "" && base.Path != "/" {
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		})
	}

	cb.srv = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = cb.srv.Serve(lis) }()
	return cb
}

// Close tears down the callback listener. Safe to call multiple times.
func (cb *callbackServer) Close() {
	shutdownCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = cb.srv.Shutdown(shutdownCtx)
}

// Wait blocks until the browser callback fires.
func (cb *callbackServer) Wait(ctx context.Context, timeout time.Duration) (CallbackResult, error) {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	select {
	case res := <-cb.result:
		return res.check()
	case <-deadline.C:
		return CallbackResult{}, errors.New("timed out waiting for browser login to complete")
	case <-ctx.Done():
		return CallbackResult{}, ctx.Err()
	}
}

// WaitOrInput blocks until either the local callback fires or the user pastes
// the redirected callback URL. The paste path makes `dari auth login` work
// from remote VMs without requiring a separate command or flag.
func (cb *callbackServer) WaitOrInput(ctx context.Context, r io.Reader, timeout time.Duration) (CallbackResult, error) {
	if r == nil {
		r = os.Stdin
	}
	fmt.Fprint(os.Stderr, "Paste callback URL: ")
	if file, ok := r.(*os.File); ok && supportsCallbackPolling {
		return cb.waitFileInput(ctx, file, timeout)
	}

	lineCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(r)
		if scanner.Scan() {
			lineCh <- scanner.Text()
			return
		}
		if err := scanner.Err(); err != nil {
			errCh <- err
			return
		}
		errCh <- io.EOF
	}()

	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		select {
		case res := <-cb.result:
			return res.check()
		case raw := <-lineCh:
			return ParseCallbackURL(raw)
		case err := <-errCh:
			if err != nil && !errors.Is(err, io.EOF) {
				return CallbackResult{}, fmt.Errorf("read callback URL: %w", err)
			}
			errCh = nil
		case <-deadline.C:
			return CallbackResult{}, errors.New("timed out waiting for browser login to complete")
		case <-ctx.Done():
			return CallbackResult{}, ctx.Err()
		}
	}
}

// ParseCallbackURL reads a callback URL pasted from a browser that cannot
// reach this machine's loopback listener.
func ParseCallbackURL(raw string) (CallbackResult, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return CallbackResult{}, errors.New("empty callback URL")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return CallbackResult{}, fmt.Errorf("parse callback URL: %w", err)
	}
	if u.Scheme == "" || u.Host == "" {
		return CallbackResult{}, errors.New("paste the full localhost callback URL, not just the code")
	}
	if scheme := strings.ToLower(u.Scheme); scheme != "http" && scheme != "https" {
		return CallbackResult{}, errors.New("callback URL must use http or https")
	}

	q := u.Query()
	res := CallbackResult{
		Code:  q.Get("code"),
		State: q.Get("state"),
		Error: cmp.Or(q.Get("error_description"), q.Get("error")),
		URL:   raw,
	}
	if res.Code == "" && res.Error == "" {
		return res, errors.New("callback URL did not include a code")
	}
	if res.Code != "" && res.State == "" {
		return res, errors.New("callback URL did not include state")
	}
	return res, nil
}

// callbackPage is what the browser tab shows once the CLI login finishes.
type callbackPage struct {
	title   string
	message string
	failed  bool
}

// The page carries Geist itself: the listener closes as soon as the redirect
// lands, so nothing the page asks for afterwards would be answered.
//
//go:embed geist.woff2
var geist []byte

// The Dari mark and Lucide's check and x, as Dari Link's pages draw them.
const (
	dariMark    = `<svg class="mark" viewBox="0 0 1024 1024" aria-label="Dari" role="img"><circle cx="512" cy="512" r="462" fill="#000"/><g fill="#fff"><path d="M227.174 643.267C309.13 501.04 353.3 382.247 461.711 379.747c100.278 6.927 172.975 162.686 217.376 263.52h110.942c-81.304-117.797-196.325-301.555-326.906-303.36-166.044-4.954-236.495 312.426-235.949 303.36"/><path d="M657.933 552.765h177.78V487.33l-224.079 18.712 44.162 15.727zM327.444 446.849h14.02v89.346h-14.02z"/><path d="M368.884 403.285h13.92v129.377h-13.92z"/><path d="M413.178 382.234h13.886v144.712h-13.886zm48.935-4.033h13.886v144.712h-13.886z"/><path d="m525.783 410.11.44.31v-.31zm-13.447.421v118.442h13.887V423.498a300 300 0 0 0-13.887-12.967"/><path d="m593.563 507.768-329.946 33.841-85.683 11.157h444.87c-9.563-15.205-19.29-30.327-29.241-44.998"/></g></svg>`
	iconOpen    = `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">`
	checkIcon   = iconOpen + `<path d="M20 6 9 17l-5-5"/></svg>`
	closeIcon   = iconOpen + `<path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`
	callbackCSS = `:root{color-scheme:dark;--page:#141415;--card:#19191a;--ink:#ededed;--muted:#b9b9bd;--rule:#303031;--mint:#8ee6bd}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--card);color:var(--ink);font:450 14px/1.5 Geist,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
main{min-height:100%;display:flex}
section{flex:1;display:flex;flex-direction:column;min-width:0;background:var(--card)}
@media (min-width:560px){body{background:var(--page)}main{align-items:center;justify-content:center;padding:24px}
section{flex:none;width:400px;border:1px solid var(--rule);border-radius:8px;box-shadow:0 25px 50px -12px rgba(0,0,0,.5);overflow:hidden}}
header{flex:none;height:52px;display:flex;align-items:center;justify-content:center;border-bottom:1px solid var(--rule)}
.mark{width:24px;height:24px}
.body{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:48px 24px 56px}
.state{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;margin:0 0 20px;border:1px solid rgba(142,230,189,.4);border-radius:6px;background:rgba(142,230,189,.1);color:var(--mint)}
.state.failed{border-color:rgba(214,69,72,.5);background:rgba(214,69,72,.1);color:#e66767}
.icon{width:22px;height:22px}
h1{font-size:20px;font-weight:550;letter-spacing:-.02em;line-height:1.3;margin:0 0 8px}
p{color:var(--muted);margin:0;overflow-wrap:anywhere}
::selection{background:var(--mint);color:var(--page)}`
)

// render draws the page as Dari Link's pages are drawn: a charcoal sheet set
// in Geist under the Dari mark, with mint for success.
func (p callbackPage) render() string {
	state := `<span class="state">` + checkIcon + `</span>`
	if p.failed {
		state = `<span class="state failed">` + closeIcon + `</span>`
	}
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>` + html.EscapeString(p.title) + `</title>
<style>@font-face{font-family:Geist;src:url(data:font/woff2;base64,` + base64.StdEncoding.EncodeToString(geist) + `) format("woff2");font-weight:100 900}
` + callbackCSS + `</style>
</head>
<body><main><section><header>` + dariMark + `</header>
<div class="body">` + state + `<h1>` + html.EscapeString(p.title) + `</h1><p>` + html.EscapeString(p.message) + `</p></div>
</section></main></body>
</html>
`
}
