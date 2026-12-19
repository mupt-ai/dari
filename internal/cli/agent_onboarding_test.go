package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/mupt-ai/dari/internal/api"
)

func TestSelectAgentModelsByNumberKeepsDefaultsOnEnter(t *testing.T) {
	models := testAgentModels()
	defaults := []string{"anthropic/claude-fable-5", "zai-org/GLM-5.3"}
	var output strings.Builder

	got, err := selectAgentModelsByNumber(strings.NewReader("\n"), &output, "Configure", nil, models, defaults, nil, testRecommendedLevels())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(choiceIDs(got), defaults) {
		t.Fatalf("selected = %q, want %q", choiceIDs(got), defaults)
	}
	if !strings.Contains(output.String(), "[x] Fable") || !strings.Contains(output.String(), "[x] GLM") {
		t.Fatalf("output does not mark defaults as selected:\n%s", output.String())
	}
}

func TestSelectAgentModelsByNumberAcceptsConfiguredList(t *testing.T) {
	got, err := selectAgentModelsByNumber(
		strings.NewReader("3, 1, 3\n"),
		io.Discard,
		"Configure",
		nil,
		testAgentModels(),
		[]string{"anthropic/claude-fable-5"},
		nil,
		testRecommendedLevels(),
	)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"openai/gpt-5.6-sol", "anthropic/claude-fable-5"}
	if !slices.Equal(choiceIDs(got), want) {
		t.Fatalf("selected = %q, want %q", choiceIDs(got), want)
	}
}

func TestSelectAgentModelsByNumberRejectsInvalidSelection(t *testing.T) {
	_, err := selectAgentModelsByNumber(
		strings.NewReader("9\n"),
		io.Discard,
		"Configure", nil,
		testAgentModels(),
		nil,
		nil,
		nil,
	)
	if err == nil || !strings.Contains(err.Error(), "invalid model number") {
		t.Fatalf("error = %v", err)
	}
}

func TestSelectAgentModelsByNumberLeavesUnconsumedStdinForAgent(t *testing.T) {
	stdin := strings.NewReader("\nleftover agent input")
	_, err := selectAgentModelsByNumber(stdin, io.Discard, "Configure", nil, testAgentModels(), []string{"anthropic/claude-fable-5"}, nil, testRecommendedLevels())
	if err != nil {
		t.Fatal(err)
	}
	remaining, err := io.ReadAll(stdin)
	if err != nil {
		t.Fatal(err)
	}
	if string(remaining) != "leftover agent input" {
		t.Fatalf("unconsumed stdin = %q", remaining)
	}
}

func TestSelectAgentModelsByNumberPreservesCurrentLevels(t *testing.T) {
	models := testAgentModels()
	current := map[string][]string{"openai/gpt-5.6-sol": {"high"}}
	got, err := selectAgentModelsByNumber(
		strings.NewReader("3\n"),
		io.Discard,
		"Configure", nil,
		models,
		nil,
		current,
		testRecommendedLevels(),
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != "openai/gpt-5.6-sol" {
		t.Fatalf("choices = %#v", got)
	}
	if !slices.Equal(got[0].Levels, []string{"high"}) {
		t.Fatalf("levels = %q, want current [high]", got[0].Levels)
	}
}

// pickerContinue moves to Continue and presses enter.
func pickerContinue(p *agentPickerState) (done, canceled bool) {
	p.cursor = len(p.items()) - 1
	return p.handleKey("enter")
}

func TestAgentPickerTogglesModelsAndEditsLevels(t *testing.T) {
	models := testAgentModels()
	models[2].SupportedLevels = []string{"off", "low", "medium", "high", "xhigh", "max"}
	p := newAgentPickerState(models, []string{"anthropic/claude-fable-5", "zai-org/GLM-5.3"}, nil, testRecommendedLevels(), nil)

	// Sol starts with the recommended medium+xhigh set checked.
	if got := p.rows[2].checkedLevels(); !slices.Equal(got, []string{"medium", "xhigh"}) {
		t.Fatalf("Sol initial levels = %q", got)
	}
	if !p.rows[2].usesRecommended() {
		t.Fatal("Sol does not report using the recommended set")
	}

	// Move down to Sol; enter selects it, enter again deselects it.
	p.handleKey("down")
	p.handleKey("down")
	if p.cursor != 2 {
		t.Fatalf("cursor = %d, want 2", p.cursor)
	}
	p.handleKey("enter")
	if !p.rows[2].selected {
		t.Fatal("Sol is not selected after enter")
	}
	p.handleKey("enter")
	if p.rows[2].selected {
		t.Fatal("Sol is still selected after second enter")
	}

	// → opens Sol's thinking levels beneath it; check high.
	p.handleKey("right")
	if p.open != 2 {
		t.Fatalf("open = %d, want 2", p.open)
	}
	for range 4 { // off, low, medium, high
		p.handleKey("down")
	}
	p.handleKey("enter")
	if got := p.rows[2].checkedLevels(); !slices.Equal(got, []string{"medium", "high", "xhigh"}) {
		t.Fatalf("levels = %q, want [medium high xhigh]", got)
	}
	if p.rows[2].usesRecommended() {
		t.Fatal("mixed levels still marked as recommended")
	}

	// ← closes it and returns to Sol's line; Continue finishes.
	p.handleKey("left")
	if p.open != -1 || p.cursor != 2 {
		t.Fatalf("open = %d cursor = %d after left", p.open, p.cursor)
	}
	done, canceled := pickerContinue(p)
	if !done || canceled {
		t.Fatalf("continue = done %v canceled %v", done, canceled)
	}
	choices := p.choices()
	if len(choices) != 2 {
		t.Fatalf("choices = %#v", choices)
	}
	if !slices.Equal(choices[0].Levels, []string{"high"}) {
		t.Fatalf("Fable levels = %q", choices[0].Levels)
	}
}

func TestAgentPickerContinueNeedsAModel(t *testing.T) {
	p := newAgentPickerState(testAgentModels(), nil, nil, nil, nil)
	if done, _ := pickerContinue(p); done || p.warning == "" {
		t.Fatalf("continued with nothing chosen: done=%v warning=%q", done, p.warning)
	}
}

func TestAgentPickerRecommendationsAreAgentSpecific(t *testing.T) {
	models := testAgentModels()
	codex := newAgentPickerState(
		models,
		[]string{"openai/gpt-5.6-sol"},
		nil,
		map[string][]string{"openai/gpt-5.6-sol": {"medium", "xhigh"}},
		nil,
	)
	if codex.rows[0].usesRecommended() {
		t.Fatal("Codex marked Fable as recommended")
	}
	if got := codex.rows[0].checkedLevels(); !slices.Equal(got, []string{"medium"}) {
		t.Fatalf("Codex Fable levels = %q, want catalog default [medium]", got)
	}
	if !codex.rows[2].usesRecommended() {
		t.Fatal("Codex did not mark Sol as recommended")
	}

	claude := newAgentPickerState(
		models,
		[]string{"anthropic/claude-fable-5", "zai-org/GLM-5.3"},
		nil,
		map[string][]string{
			"anthropic/claude-fable-5": {"high"},
			"zai-org/GLM-5.3":          {"high"},
		},
		nil,
	)
	if !claude.rows[0].usesRecommended() {
		t.Fatal("Claude Code did not mark Fable as recommended")
	}
	if claude.rows[2].usesRecommended() {
		t.Fatal("Claude Code marked Sol as recommended")
	}
}

func TestAgentPickerLevelEditingRestoresRecommendedWhenEmptied(t *testing.T) {
	models := testAgentModels()
	models[2].SupportedLevels = []string{"off", "low", "medium", "high", "xhigh", "max"}
	p := newAgentPickerState(models, []string{"openai/gpt-5.6-sol"}, nil, testRecommendedLevels(), nil)

	// Open Sol's levels and uncheck everything.
	p.handleKey("down")
	p.handleKey("down")
	p.handleKey("right")
	for _, key := range []string{"down", "down", "down", "enter", "down", "down", "enter"} { // medium, xhigh
		p.handleKey(key)
	}
	if got := p.rows[2].checkedLevels(); len(got) != 0 {
		t.Fatalf("levels = %q, want none", got)
	}

	// Closing falls back to the recommended set.
	p.handleKey("left")
	if got := p.rows[2].checkedLevels(); !slices.Equal(got, []string{"medium", "xhigh"}) {
		t.Fatalf("levels after close = %q, want recommended [medium xhigh]", got)
	}
}

func TestAgentPickerKeyParsing(t *testing.T) {
	got := parseAgentPickerKeys([]byte("\x1b[B\x1b[C j\r"))
	want := []string{"down", "right", " ", "j", "enter"}
	if !slices.Equal(got, want) {
		t.Fatalf("keys = %q, want %q", got, want)
	}
	if got := parseAgentPickerKeys([]byte("\x03")); !slices.Equal(got, []string{"quit"}) {
		t.Fatalf("ctrl-c = %q, want [quit]", got)
	}
	if got := parseAgentPickerKeys([]byte("\x1b")); !slices.Equal(got, []string{"esc"}) {
		t.Fatalf("esc = %q, want [esc]", got)
	}
}

func TestAgentPickerRowKeepsCustomCurrentLevels(t *testing.T) {
	model := agentModel{
		ID:              "zai-org/GLM-5.3",
		SupportedLevels: []string{"low", "high", "max"},
	}
	row := newAgentPickerRow(model, []string{"max"}, []string{"high"})
	if got := row.checkedLevels(); !slices.Equal(got, []string{"max"}) {
		t.Fatalf("levels = %q, want current [max]", got)
	}
	if row.usesRecommended() {
		t.Fatal("custom levels reported as recommended")
	}

	// A current level outside the supported list stays selectable.
	row = newAgentPickerRow(model, []string{"medium"}, []string{"high"})
	if !slices.Contains(row.levelOpts, "medium") {
		t.Fatalf("level options = %q, want to include current medium", row.levelOpts)
	}
	if got := row.checkedLevels(); !slices.Equal(got, []string{"medium"}) {
		t.Fatalf("levels = %q, want [medium]", got)
	}
}

func TestClaudeOAuthPromptKeepsURLWhole(t *testing.T) {
	url := "https://claude.example.test/authorize?" + strings.Repeat("a", 120)
	lines := agentOAuthLines(claudeSubscription, url, true, "", 80)
	// Wrapped pieces stay inside the indent and link to the whole URL.
	for _, line := range lines[2:4] {
		if ansiVisibleWidth(line) > 80 || !strings.HasPrefix(line, "  ") || !strings.Contains(line, "\033]8;;"+url+"\033\\") {
			t.Fatalf("URL line %q", line)
		}
	}
	output := stripANSI(strings.Join(lines, "\n"))
	output = regexp.MustCompile(`\x1b\]8;;[^\x1b]*\x1b\\`).ReplaceAllString(output, "")
	output = strings.ReplaceAll(output, "\n  ", "")
	for _, text := range []string{"Connect Claude Code", "Opened in your browser", url, "code#state"} {
		if !strings.Contains(output, text) {
			t.Errorf("OAuth prompt missing %q:\n%s", text, output)
		}
	}
}
func TestClaudeCodeInputIgnoresSplitTerminalEscapes(t *testing.T) {
	input := agentCodeInputState{}
	chunks := [][]byte{
		[]byte("\x1b["),
		[]byte("A\x1b[20"),
		[]byte("0~test-code#test-state\x1b[2"),
		[]byte("01~\r"),
	}
	var submitted, canceled bool
	for _, chunk := range chunks {
		submitted, canceled = input.update(chunk)
	}
	if !submitted || canceled {
		t.Fatalf("submitted = %t, canceled = %t", submitted, canceled)
	}
	if want := "test-code#test-state"; input.value != want {
		t.Fatalf("input = %q, want %q", input.value, want)
	}
}

func TestClaudeCodeInputCtrlCCancels(t *testing.T) {
	input := agentCodeInputState{value: "partial"}
	submitted, canceled := input.update([]byte{0x03})
	if input.value != "partial" || submitted || !canceled {
		t.Fatalf("input = %q, submitted = %t, canceled = %t", input.value, submitted, canceled)
	}
}

func TestListAgentModelsIncludesGPT6ReasoningLevels(t *testing.T) {
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/organizations/current/routers/model-catalog" {
			t.Fatalf("unexpected request path %q", r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"groups": []map[string]any{{
			"supports_managed_key": true,
			"models": []map[string]any{
				{
					"id": "openai/gpt-6-sol", "display_name": "GPT-6 Sol", "provider": "openai",
					"default_provider": "openai", "default_thinking_level": "medium", "supports_managed_key": true,
					"supported_thinking_levels": []string{"off", "low", "medium", "high", "xhigh", "max"},
				},
				{
					"id": "openai/gpt-6-luna", "display_name": "GPT-6 Luna", "provider": "openai",
					"default_provider": "openai", "default_thinking_level": "medium", "supports_managed_key": true,
					"supported_thinking_levels": []string{"off", "low", "medium", "high", "xhigh", "max"},
				},
			},
		}}})
	}))
	defer server.Close()

	models, err := listAgentModels(context.Background(), api.New(server.URL))
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 2 {
		t.Fatalf("models = %#v", models)
	}
	// The CLI sorts the dynamic API catalog for display and preserves every
	// supported level so the nested picker can change reasoning independently.
	if models[0].ID != "openai/gpt-6-luna" || models[1].ID != "openai/gpt-6-sol" {
		t.Fatalf("model order = %q, %q", models[0].ID, models[1].ID)
	}
	wantLevels := []string{"off", "low", "medium", "high", "xhigh", "max"}
	for _, model := range models {
		if !slices.Equal(model.SupportedLevels, wantLevels) {
			t.Fatalf("%s levels = %q, want %q", model.ID, model.SupportedLevels, wantLevels)
		}
	}
}

func writeAgentModelCatalog(t *testing.T, w http.ResponseWriter) {
	t.Helper()
	_ = json.NewEncoder(w).Encode(map[string]any{"groups": []map[string]any{{
		"provider":             "managed",
		"supports_managed_key": true,
		"models": []map[string]any{
			{"id": "anthropic/claude-fable-5-1", "display_name": "Fable 5.1", "provider": "anthropic", "default_provider": "anthropic", "default_thinking_level": "high", "supports_managed_key": true},
			{"id": "openai/gpt-5.6-sol", "display_name": "Sol", "provider": "openai", "default_provider": "openai", "default_thinking_level": "medium", "supports_managed_key": true},
			{"id": "zai-org/GLM-5.3-Flash", "display_name": "GLM Flash", "provider": "fireworks", "default_provider": "fireworks", "default_thinking_level": "high", "supports_managed_key": true},
			{"id": "xai/grok-4.7", "display_name": "Grok", "provider": "xai", "default_provider": "xai", "default_thinking_level": "high", "supports_managed_key": true},
			{"id": "zai-org/GLM-5.3", "display_name": "GLM", "provider": "fireworks", "default_provider": "fireworks", "default_thinking_level": "high", "supports_managed_key": true},
		},
	}}})
}

func testRecommendedLevels() map[string][]string {
	return map[string][]string{
		"anthropic/claude-fable-5": {"high"},
		"zai-org/GLM-5.3":          {"high"},
		"openai/gpt-5.6-sol":       {"medium", "xhigh"},
	}
}

func testAgentModels() []agentModel {
	return []agentModel{
		{
			ID:                   "anthropic/claude-fable-5",
			Maker:                "Anthropic",
			DisplayName:          "Fable",
			Provider:             "anthropic",
			DefaultProvider:      "anthropic",
			DefaultThinkingLevel: "medium",
		},
		{
			ID:                   "zai-org/GLM-5.3",
			Maker:                "Z.ai",
			DisplayName:          "GLM",
			Provider:             "fireworks",
			DefaultProvider:      "fireworks",
			DefaultThinkingLevel: "high",
		},
		{
			ID:                   "openai/gpt-5.6-sol",
			Maker:                "OpenAI",
			DisplayName:          "Sol",
			Provider:             "openai",
			DefaultProvider:      "openai",
			DefaultThinkingLevel: "medium",
		},
	}
}

func TestEnsurePiAgentRouterSkipsPutForUnchangedSelectionInAnyOrder(t *testing.T) {
	var putRequests int
	server := newAgentTestServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/organizations/current/routers/model-suggestions":
			_ = json.NewEncoder(w).Encode(map[string]any{"suggestions": []map[string]any{{
				"id": "codex", "models": map[string][]string{"anthropic/claude-fable-5": {"high"}, "zai-org/GLM-5.3": {"high"}},
			}}})

		case r.Method == http.MethodGet && r.URL.Path == "/v1/organizations/current/credentials":
			_ = json.NewEncoder(w).Encode(map[string]any{"credentials": []any{}})

		case r.Method == http.MethodGet && r.URL.Path == "/v1/organizations/current/routers":
			// Default router lists the same models as the picker defaults,
			// but in the opposite order.
			_ = json.NewEncoder(w).Encode(map[string]any{"routers": []map[string]any{{
				"id":                    "rtr_default",
				"name":                  "Default",
				"is_default":            true,
				"enabled_models":        []string{"zai-org/GLM-5.3", "anthropic/claude-fable-5"},
				"model_providers":       map[string]string{"anthropic/claude-fable-5": "anthropic", "zai-org/GLM-5.3": "fireworks"},
				"model_thinking_levels": map[string][]string{"anthropic/claude-fable-5": {"high"}, "zai-org/GLM-5.3": {"high"}},
			}}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/organizations/current/routers/model-catalog":
			writeAgentModelCatalog(t, w)
		case r.Method == http.MethodPut:
			putRequests++
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "rtr_default"})
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	useTestAPIKey(t)
	t.Setenv("DARI_API_URL", server.URL)
	routerID, err := ensureAgentRouter(
		context.Background(),
		"pi",
		agentRoutingAccess{apiURL: server.URL, scope: "test-org", key: "dari_route"},
		false,
		strings.NewReader("n\n\n"),
		io.Discard,
	)
	if err != nil {
		t.Fatal(err)
	}
	if routerID != "rtr_default" {
		t.Fatalf("router ID = %q", routerID)
	}
	if putRequests != 0 {
		t.Fatalf("PUT requests = %d, want 0", putRequests)
	}
}

func TestAgentPickerLinesGroupByMakerAndAlign(t *testing.T) {
	models := testAgentModels()
	models[0].DisplayName = "A Very Long Model Name Indeed"
	p := newAgentPickerState(models, []string{"anthropic/claude-fable-5"}, nil, testRecommendedLevels(), nil)
	plain := stripANSI(strings.Join(agentPickerLines("Choose models", []string{"note one", "note two"}, p), "\n"))

	// Each maker the catalog names heads its models, not the provider
	// serving them (GLM is served by Fireworks); Continue and the keys, one
	// to a line, follow.
	if strings.Contains(plain, "Fireworks") {
		t.Fatalf("GLM headed by the provider serving it:\n%s", plain)
	}
	for _, want := range []string{"  note one\n  note two\n\n  Anthropic\n", "\n  Z.ai\n", "\n  OpenAI\n", "Continue →\n\n  ↑↓ move · enter select · → thinking levels · ← close · esc back"} {
		if !strings.Contains(plain, want) {
			t.Fatalf("missing %q in:\n%s", want, plain)
		}
	}
	// The thinking column lines up across rows regardless of name length.
	levelCols := map[int]bool{}
	for _, line := range strings.Split(plain, "\n") {
		if (strings.Contains(line, "○ ") || strings.Contains(line, "◉ ")) && !strings.Contains(line, "medium") {
			levelCols[runeIndex(line, "high")] = true
		}
	}
	if len(levelCols) != 1 {
		t.Fatalf("level column positions = %v, want one:\n%s", levelCols, plain)
	}
}

func TestAgentTUIRenderDrawsAFrameOverTheWholeScreen(t *testing.T) {
	for _, size := range [][2]int{{0, 0}, {120, 40}, {60, 34}, {100, 12}} {
		var out strings.Builder
		session := &agentTUISession{stderr: &out}
		session.setSize(size[0], size[1])
		session.render([]string{"one", "", agentHintLine("enter continue")})
		got := out.String()
		// Raw mode needs \r\n, and the page starts at the top of the screen.
		if !strings.HasPrefix(got, "\033[H") || strings.Contains(strings.ReplaceAll(got, "\r\n", ""), "\n") {
			t.Fatalf("%v: page = %q", size, got)
		}
		// Every row of the terminal is drawn, the frame's edges across all of it.
		rows := strings.Split(stripANSI(strings.TrimPrefix(got, "\033[H")), "\r\n")
		cols, want := session.termCols(), session.termRows()
		if len(rows) != want {
			t.Fatalf("%v: drew %d rows, want %d", size, len(rows), want)
		}
		for _, edge := range []string{rows[0], rows[len(rows)-1]} {
			if n := len([]rune(edge)); n != cols {
				t.Fatalf("%v: edge is %d cells, want %d: %q", size, n, cols, edge)
			}
		}
		// The keys sit on the last row inside the frame, the page above them.
		if !strings.Contains(rows[0], "dari.dev") || !strings.Contains(rows[len(rows)-2], "enter continue") || !strings.Contains(strings.Join(rows[:len(rows)-2], "\n"), "  one") {
			t.Fatalf("%v: page:\n%s", size, strings.Join(rows, "\n"))
		}
		// A terminal tall enough has Dari's mark over the page.
		if header := strings.Contains(got, dariLogo[0]); header != (want >= agentHeaderRows) {
			t.Fatalf("%v: mark shown = %v", size, header)
		}
	}
}

// A page taller than the terminal scrolls to the line under the cursor,
// with its keys still at the foot and no line of the page held in place.
func TestAgentTUIScrollsATallPageToItsFocus(t *testing.T) {
	page := []string{"title", ""}
	for i := range 40 {
		page = append(page, agentFocused(fmt.Sprintf("option %02d", i), i == 30))
	}
	page = append(page, "", agentHintLine("enter confirm"))
	var out strings.Builder
	session := &agentTUISession{stderr: &out}
	session.setSize(80, 20)
	session.render(page)
	rows := strings.Split(stripANSI(out.String()), "\r\n")
	screen := strings.Join(rows, "\n")
	if len(rows) != 20 || !strings.Contains(rows[len(rows)-2], "enter confirm") {
		t.Fatalf("drew %d rows:\n%s", len(rows), screen)
	}
	for _, want := range []string{"option 30", "↑ more", "↓ more"} {
		if !strings.Contains(screen, want) {
			t.Errorf("the screen lacks %q:\n%s", want, screen)
		}
	}
	if strings.Contains(screen, "option 39") {
		t.Errorf("the page's last line is held over the keys:\n%s", screen)
	}
	// At the page's end its last line is the last one shown, with nothing more below.
	page[2+30], page[2+39] = "option 30", agentFocused("option 39", true)
	out.Reset()
	session.render(page)
	rows = strings.Split(stripANSI(out.String()), "\r\n")
	if screen = strings.Join(rows, "\n"); !strings.Contains(rows[len(rows)-5], "option 39") || strings.Contains(screen, "↓ more") {
		t.Errorf("the end of the page:\n%s", screen)
	}
}

func TestAgentPickerNeverSubmitsEmptyLevels(t *testing.T) {
	// A model with supported levels but no recommended set, no default
	// level, and no current router levels must still get a level.
	models := []agentModel{{
		ID:              "openai/gpt-5.6-terra",
		DisplayName:     "Terra",
		Provider:        "openai",
		DefaultProvider: "openai",
		SupportedLevels: []string{"low", "medium", "high"},
	}}
	p := newAgentPickerState(models, []string{"openai/gpt-5.6-terra"}, nil, nil, nil)
	if got := p.rows[0].checkedLevels(); !slices.Equal(got, []string{"low"}) {
		t.Fatalf("initial levels = %q, want first supported [low]", got)
	}

	// Emptying the level checklist and closing restores a usable set too.
	p.handleKey("right")
	p.handleKey("down")
	p.handleKey("enter") // uncheck low
	if got := p.rows[0].checkedLevels(); len(got) != 0 {
		t.Fatalf("levels = %q, want none", got)
	}
	p.handleKey("left")
	if got := p.rows[0].checkedLevels(); !slices.Equal(got, []string{"low"}) {
		t.Fatalf("levels after exit = %q, want fallback [low]", got)
	}

	done, canceled := pickerContinue(p)
	if !done || canceled {
		t.Fatalf("enter = done %v canceled %v", done, canceled)
	}
	choices := p.choices()
	if len(choices) != 1 || len(choices[0].Levels) == 0 {
		t.Fatalf("choices = %#v, want one model with levels", choices)
	}
}

func stripANSI(s string) string {
	re := regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`)
	return re.ReplaceAllString(s, "")
}

func TestSecretDisplayMasksTheKey(t *testing.T) {
	if got := secretDisplay("sk-secret", 80); strings.Contains(got, "sk-secret") || strings.Count(got, "•") != len("sk-secret") {
		t.Errorf("secretDisplay = %q", got)
	}
	if got := secretDisplay(strings.Repeat("x", 200), 40); strings.Count(got, "•") != 34 {
		t.Errorf("long secret shows %d bullets", strings.Count(got, "•"))
	}
}

func TestAgentPickerKeyParsing2(t *testing.T) {
	if got := parseAgentPickerKeys([]byte("\x1b[B\x1b[C\r")); !slices.Equal(got, []string{"down", "right", "enter"}) {
		t.Fatalf("keys = %q", got)
	}
}

func TestAgentPickerEscGoesBackAndQuitLeaves(t *testing.T) {
	p := &agentPickerState{rows: []agentPickerRow{{selected: true}}, open: -1}
	if _, canceled := p.handleKey("esc"); !canceled || p.quit {
		t.Fatalf("esc: canceled=%v quit=%v", canceled, p.quit)
	}
	if _, canceled := p.handleKey("quit"); !canceled || !p.quit {
		t.Fatalf("quit: canceled=%v quit=%v", canceled, p.quit)
	}
}

func TestDropAgentStepTakesBackTheLastMatchingLine(t *testing.T) {
	held := agentScreen.lines
	t.Cleanup(func() { agentScreen.lines = held })
	agentScreen.lines = []string{"✓ Accounts: 2 connected", ansiGreen + "✓" + ansiReset + " Models: A, B", "other"}
	dropAgentStep("Models: ")
	if len(agentScreen.lines) != 2 || agentScreen.lines[1] != "other" {
		t.Fatalf("lines = %q", agentScreen.lines)
	}
}

func TestAgentPickerLevelsLastAndOpenLevelsLineUp(t *testing.T) {
	models := testAgentModels()
	models[2].SupportedLevels = []string{"low", "medium", "high", "xhigh"}
	p := newAgentPickerState(models, []string{"openai/gpt-5.6-sol"}, nil, testRecommendedLevels(), nil)
	p.cursorOn(2)
	p.handleKey("right")
	plain := stripANSI(strings.Join(agentPickerLines("Choose models", nil, p), "\n"))
	lines := strings.Split(plain, "\n")
	// The levels share one line, after the name.
	i := slices.IndexFunc(lines, func(line string) bool { return strings.Contains(line, "Sol") })
	if i < 0 || !strings.HasSuffix(lines[i], "medium, xhigh") {
		t.Fatalf("Sol line:\n%s", plain)
	}
	// The open model's levels sit between two rules and line up with its
	// displayed levels.
	if !strings.Contains(lines[i+1], "──") || !strings.Contains(lines[i+6], "──") || runeIndex(lines[i+2], "low") != runeIndex(lines[i], "medium") {
		t.Fatalf("levels not lined up:\n%s", plain)
	}
	// Esc on the payment page comes back to the models.
	p.closeRow()
	p.paying = true
	if _, canceled := p.handleKey("esc"); canceled || p.paying {
		t.Fatalf("esc on payment: canceled=%v paying=%v", canceled, p.paying)
	}
}

func runeIndex(s, sub string) int {
	i := strings.Index(s, sub)
	if i < 0 {
		return -1
	}
	return len([]rune(s[:i]))
}

func TestSessionPinningDescriptionsAlignUnderLabelsAndWrap(t *testing.T) {
	lines := agentChoiceLines("When should Dari pick the model?", nil, nil, []agentChoiceOption{
		{label: "Every turn", description: "Dari picks the best model for each request."},
		{label: "Once per session", description: "Dari picks when a session starts and keeps that model. Each subagent gets its own pick, then keeps it."},
	}, 0, "esc back", 40)
	plain := []string{}
	for _, line := range lines {
		plain = append(plain, stripANSI(line))
	}
	labelCol := runeIndex(plain[2], "Every")
	if labelCol < 0 || runeIndex(plain[3], "Dari") != labelCol {
		t.Fatalf("description not under label:\n%s", strings.Join(plain, "\n"))
	}
	// A blank line sets the first option's description apart from the second.
	last := slices.IndexFunc(plain, func(line string) bool { return strings.Contains(line, "request.") })
	if last < 0 || plain[last+1] != "" || !strings.Contains(plain[last+2], "Once per session") {
		t.Fatalf("no space between options:\n%s", strings.Join(plain, "\n"))
	}
	for _, line := range plain {
		if len([]rune(line)) > 40 {
			t.Fatalf("line wider than the page: %q", line)
		}
	}
}

func TestAccountsKeyRefusesAnEmptyKey(t *testing.T) {
	cmd := newAccountsLocalKeyCmd()
	cmd.SetArgs([]string{"anthropic", "  "})
	cmd.SilenceUsage, cmd.SilenceErrors = true, true
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "empty") {
		t.Fatalf("empty key error = %v", err)
	}
}

// A payment row wider than the page continues on the next line, under its
// first choice, rather than running past the page's edge.
func TestPaymentRowsWrapToThePage(t *testing.T) {
	model := agentModel{ID: "anthropic/claude-opus-5-5", DisplayName: "Claude Opus 5.5", Provider: "anthropic"}
	p := newAgentPickerState([]agentModel{model}, []string{model.ID}, nil, nil, map[string][]agentModelSource{model.ID: {
		{kind: "key", label: "Anthropic Key"}, {kind: "managed", label: "Dari Credits"}, {kind: "connect", label: "Connect Claude Code"},
	}})
	p.paying, p.fixed, p.width = true, true, 60
	plain := stripANSI(strings.Join(agentPickerLines("Pay", nil, p), "\n"))
	for _, line := range strings.Split(plain, "\n") {
		if ansiVisibleWidth(line) > 60 {
			t.Fatalf("line wider than the page:\n%s", plain)
		}
	}
	if !strings.Contains(plain, "+ Connect Claude Code") {
		t.Fatalf("a choice was lost:\n%s", plain)
	}
}
