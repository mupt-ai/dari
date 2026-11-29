package antigravity

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The proxy forwards Antigravity CLI's calls to the router, naming the agent,
// and its status line shows the routing status of the
// conversation asking.
func TestProxy(t *testing.T) {
	var forwarded []string
	router := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		forwarded = append(forwarded, r.URL.RequestURI()+" "+r.Header.Get("Authorization")+" "+r.Header.Get("x-dari-client-harness")+" "+string(body))
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"models":[{"name":"models/dari/routing"}]}`)
			return
		}
		model := "anthropic/claude-opus-5-5"
		if strings.Contains(string(body), "child") {
			model = "google/gemini-3-pro"
		}
		w.Header().Set("x-dari-selected-model", model)
		w.Header().Set("x-dari-thinking-level", "high")
		w.Header().Set("x-dari-lease-turns-remaining", "2")
		_, _ = io.WriteString(w, `data: {}`+"\n\n")
	}))
	defer router.Close()
	t.Setenv("DARI_NO_ACTIVITY_LINK", "1")
	dir := t.TempDir()
	proxyURL, stop, err := startProxy("route_a", router.URL+"/rtr_a", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()

	// Antigravity CLI lists only what its gateway serves: the router's list
	// for this agent.
	list, _ := http.NewRequest(http.MethodGet, proxyURL+"/v1beta/models?pageSize=1000", nil)
	list.Header.Set("Authorization", "Bearer route_a")
	response, err := http.DefaultClient.Do(list)
	if err != nil {
		t.Fatal(err)
	}
	listed, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(listed) != `{"models":[{"name":"models/dari/routing"}]}` || len(forwarded) != 1 || forwarded[0] != "/rtr_a/v1beta/models?pageSize=1000 Bearer route_a antigravity " {
		t.Fatalf("model list = %s, forwarded = %q", listed, forwarded)
	}
	forwarded = nil

	call := func(key, conversation string) int {
		t.Helper()
		body := `{"systemInstruction":{"parts":[{"text":"App Data Directory: /h/.gemini/antigravity-cli\nConversation ID: ` + conversation + `\n"}]}}`
		request, _ := http.NewRequest(http.MethodPost, proxyURL+"/v1beta/models/dari/routing:streamGenerateContent?alt=sse", strings.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+key)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(response.Body)
		response.Body.Close()
		return response.StatusCode
	}
	const main = "08af35b5-0dfd-4c12-a90a-6f68fd3d4824"
	const child = "1b2c3d4e-0dfd-4c12-a90a-6f68fd3d4824"
	if status := call("other", main); status != http.StatusUnauthorized {
		t.Fatalf("wrong key: status %d", status)
	}
	if status := call("route_a", main); status != http.StatusOK {
		t.Fatalf("status %d", status)
	}
	if len(forwarded) != 1 || !strings.HasPrefix(forwarded[0], "/rtr_a/v1beta/models/dari/routing:streamGenerateContent?alt=sse Bearer route_a antigravity ") {
		t.Fatalf("forwarded = %q", forwarded)
	}
	// A subagent's reply does not replace the main conversation's status.
	if status := call("route_a", child+` child`); status != http.StatusOK {
		t.Fatalf("status %d", status)
	}

	if line := StatusLine(strings.NewReader(`{"conversation_id":"`+main+`"}`), dir); line != "anthropic/claude-opus-5-5 · high · lease 3 turns left" {
		t.Errorf("main status line = %q", line)
	}
	// Before Antigravity CLI names its conversation, the last reply's.
	if line := StatusLine(strings.NewReader(`{"conversation_id":""}`), dir); !strings.HasPrefix(line, "google/gemini-3-pro") {
		t.Errorf("unnamed status line = %q", line)
	}
}
