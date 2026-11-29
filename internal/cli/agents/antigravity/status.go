package antigravity

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/mupt-ai/dari/internal/cli/agents"
)

// A launch puts a proxy between Antigravity CLI and the router, which names
// the agent to the router, so the model list Antigravity CLI reads is this
// agent's. Antigravity CLI reads no response headers, so the proxy also keeps
// each conversation's routing status in a directory, and its status line runs
// `dari agent-status --antigravity <dir>`.

// latestStatus holds the last reply's status, for a status line drawn before
// Antigravity CLI names its conversation.
const latestStatus = "latest"

// conversationID is the conversation Antigravity CLI names in its system
// prompt, beside its app data directory, read from the request's JSON.
var (
	conversationID = regexp.MustCompile(`App Data Directory: [^"]*?Conversation ID: (` + uuidPattern + `)`)
	uuid           = regexp.MustCompile(`^` + uuidPattern + `$`)
)

const uuidPattern = `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`

type conversationKey struct{}

// startProxy serves the proxy for the router at baseURL, writing statuses to
// dir, and returns its URL and a function that stops it.
func startProxy(key, baseURL, dir string) (string, func(), error) {
	target, err := url.Parse(baseURL)
	if err != nil || target.Host == "" || (target.Scheme != "http" && target.Scheme != "https") {
		return "", nil, fmt.Errorf("invalid Antigravity CLI routing endpoint %q", baseURL)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", nil, fmt.Errorf("listen for Antigravity CLI routing proxy: %w", err)
	}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(target)
			request.Out.Header.Set(agents.ClientHarnessHeader, Harness)
		},
		FlushInterval: -1,
		ModifyResponse: func(response *http.Response) error {
			if response.StatusCode < 200 || response.StatusCode >= 300 || !strings.Contains(response.Request.URL.Path, "enerateContent") {
				return nil
			}
			status := agents.StatusFromHeaders(response.Header)
			if status.String() == "" {
				return nil
			}
			conversation, _ := response.Request.Context().Value(conversationKey{}).(string)
			writeStatus(dir, conversation, status)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Dari routing upstream unavailable", http.StatusBadGateway)
		},
	}
	server := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Only Antigravity CLI, holding the routing key, may use the proxy.
			if r.Header.Get("Authorization") != "Bearer "+key {
				http.Error(w, "Unauthorized", http.StatusUnauthorized)
				return
			}
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, "read request", http.StatusBadRequest)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
			if match := conversationID.FindSubmatch(body); match != nil {
				r = r.WithContext(context.WithValue(r.Context(), conversationKey{}, string(match[1])))
			}
			proxy.ServeHTTP(w, r)
		}),
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = server.Serve(listener)
	}()
	stop := func() {
		_ = server.Close()
		<-done
	}
	return "http://" + listener.Addr().String(), stop, nil
}

// writeStatus saves the status for the conversation and as the latest.
func writeStatus(dir, conversation string, status agents.Status) {
	data, err := json.Marshal(status)
	if err != nil {
		return
	}
	for _, name := range []string{conversation, latestStatus} {
		if name == "" {
			continue
		}
		path := filepath.Join(dir, name+".json")
		temporary := path + ".tmp"
		if os.WriteFile(temporary, data, 0o600) == nil {
			_ = os.Rename(temporary, path)
		}
	}
}

// StatusLine is the status line for the status line input Antigravity CLI
// sends on stdin: its conversation's routing status, saved in dir.
func StatusLine(input io.Reader, dir string) string {
	var payload struct {
		ConversationID string `json:"conversation_id"`
	}
	_ = json.NewDecoder(io.LimitReader(input, 1<<20)).Decode(&payload)
	names := []string{latestStatus}
	if uuid.MatchString(payload.ConversationID) {
		names = append([]string{payload.ConversationID}, names...)
	}
	for _, name := range names {
		data, err := os.ReadFile(filepath.Join(dir, name+".json"))
		if err != nil {
			continue
		}
		var status agents.Status
		if json.Unmarshal(data, &status) == nil {
			return status.String()
		}
	}
	return ""
}
