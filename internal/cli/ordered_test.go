package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/gateway"
)

func TestOrderedRanking(t *testing.T) {
	var options []orderedOption
	if err := json.Unmarshal([]byte(`[{"id":"a/x","accounts":[{"name":"FIRST","id":"one"},{"name":"SECOND","id":"two"}]},{"id":"b/y","accounts":[{"name":"SECOND","id":"two"}]}]`), &options); err != nil {
		t.Fatal(err)
	}
	var s orderedSpec
	if err := s.rank([]string{"b/y=two", "a/x=SECOND,FIRST"}, options); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(s.Models, []string{"b/y", "a/x"}) || !reflect.DeepEqual(s.Ordered.Accounts["a/x"], []string{"two", "one"}) {
		t.Fatal(s)
	}
	for _, bad := range [][]string{{"b/y=FIRST"}, {"a/x=one,FIRST"}, {"a/x=two", "a/x=one"}, {"a/x="}, {"c/z=two"}, nil} {
		if err := s.rank(bad, options); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
}

func TestOrderedAssignmentPreservesAutoAndOtherAgents(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	if err := gateway.Save(gateway.Settings{AgentRouters: map[string]string{"pi": "original"}}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"pi", "pi", "muse"} {
		if err := assignOrdered(name, "dari-ordered-test"); err != nil {
			t.Fatal(err)
		}
	}
	if err := assignOrdered("pi", ""); err != nil {
		t.Fatal(err)
	}
	s, _, err := gateway.Load()
	if err != nil || s.AgentRouters["pi"] != "original" || s.OrderedRouters["muse"] != "dari-ordered-test" || s.OrderedRouters["pi"] != "" {
		t.Fatalf("failed to restore assignment: %v", err)
	}
}

func TestFallbackSessionUsesOnlyVerifiedLocalWindow(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	t.Setenv("TMPDIR", t.TempDir())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		fmt.Fprint(w, `{"data":[{"id":"inkling-2-mini","context_window":8192}]}`)
	}))
	defer server.Close()
	t.Setenv("DARI_INFERENCE_PORT", strings.Split(server.URL, ":")[2])
	for _, window := range []string{"8192", "16384"} {
		var output bytes.Buffer
		cmd := newRootCmd("dev")
		cmd.SetArgs([]string{"local", "fallback-session", "inkling-2-mini", window})
		cmd.SetIn(strings.NewReader(""))
		cmd.SetOut(&output)
		cmd.SetErr(io.Discard)
		err := cmd.Execute()
		if window == "8192" {
			if err != nil || output.String() != server.URL+"/v1\n" {
				t.Fatalf("endpoint %s, error %v", output.String(), err)
			}
		} else if err == nil || output.Len() != 0 {
			t.Fatalf("accepted small window %q", output.String())
		}
	}
}

func TestOrderedUsesSubscriptionWindow(t *testing.T) {
	m := orderedModels()
	if m.SessionWindow != 0 || len(m.ContextWindows) != 0 {
		t.Fatal("Ordered should retain the normal routing window")
	}
}

func TestOrderedGatewayRewriteRoundTrip(t *testing.T) {
	original := []byte(`{"name":"work","reset_min_hours":24,"private":true,"payment":{"allow":["subscription","key"]},"native_compaction":false,"models":[{"id":"a/x","thinking":["high"],"sources":["plan"]},"b/y"],"routing":{"retries":0,"session_pinning":false,"ordered":{"accounts":{"a/x":["one"],"b/y":["two"]}}}}`)
	spec, err := decodeOrdered(original)
	if err != nil {
		t.Fatal(err)
	}
	previous := spec
	spec.Models = []string{"b/y", "a/x"}
	spec.Ordered.Local = &orderedLocal{Model: "local", Window: 8192}
	data, err := json.Marshal(spec.payload()["spec"])
	if err != nil {
		t.Fatal(err)
	}
	edited, err := decodeOrdered(data)
	if err != nil || edited.Models[0] != "b/y" || edited.Ordered.Local == nil || edited.raw["private"] != true || edited.expanded["a/x"] == nil {
		t.Fatal(edited, err)
	}
	restored, err := json.Marshal(previous.payload()["spec"])
	if err != nil {
		t.Fatal(err)
	}
	var want, got any
	if json.Unmarshal(original, &want) != nil || json.Unmarshal(restored, &got) != nil || !reflect.DeepEqual(got, want) {
		t.Fatal(string(restored))
	}
}
