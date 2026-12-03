package cli

import (
	"strings"
	"testing"
)

func TestSavedLocalSettingsRoundTrip(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	if _, ok := loadSavedLocal("inkling-2-mini"); ok {
		t.Fatal("nothing saved yet")
	}
	if err := saveLocal("inkling-2-mini", savedLocal{32768, "official"}); err != nil {
		t.Fatal(err)
	}
	if got, ok := loadSavedLocal("inkling-2-mini"); !ok || got.ContextWindow != 32768 || got.Weights != "official" {
		t.Fatalf("got %+v %v", got, ok)
	}
}

func TestStatusPageShowsWhatIsMissingAndWhoChoseTheSetting(t *testing.T) {
	model, plan := testLocalModel(t)
	plan.setting.Warning = "Tight."
	page := func(st localStatus) string {
		st.model, st.plan, st.suggested = model, plan, plan.setting
		return stripAgentANSI(strings.Join(localStatusLines(st), "\n"))
	}
	if p := page(localStatus{}); !strings.Contains(p, "Not Downloaded") || !strings.Contains(p, "Not Running") || !strings.Contains(p, "Suggested") || !strings.Contains(p, "Tight.") {
		t.Fatalf("fresh:\n%s", p)
	}
	p := page(localStatus{weights: true, engine: true, chosen: true, running: 16384})
	if !strings.Contains(p, "Ready") || !strings.Contains(p, "Your Choice") || !strings.Contains(p, "Running · 16K Tokens · Restart To Use Your New Setting") {
		t.Fatalf("set up and running an older setting:\n%s", p)
	}
	if h := stripAgentANSI(localStatusHint(localStatus{plan: plan, weights: true, engine: true})); strings.Contains(h, "download") {
		t.Fatalf("nothing to download: %s", h)
	}
}
