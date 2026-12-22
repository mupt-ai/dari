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
	if err := saveLocal("inkling-2-mini", 32768, "official"); err != nil {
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

func TestChosenModelIsWhatABareLocalLaunches(t *testing.T) {
	t.Setenv("DARI_CONFIG_DIR", t.TempDir())
	if got := defaultLocalModel(); got != "inkling-2-mini" {
		t.Fatalf("nothing chosen: %s", got)
	}
	if err := saveLocal("qwen4-35b-a3b", 16384, "4bit"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"qwen4-35b-a3b", "inkling-2-mini", "qwen4-35b-a3b"} {
		if err := saveDefaultLocal(name); err != nil {
			t.Fatal(err)
		}
		if launch, _ := parseAgentLaunch([]string{"claude", "--local"}); launch.localModel != name {
			t.Fatalf("chose %s, launches %s", name, launch.localModel)
		}
	}
	// Choosing a model keeps its settings, and naming one still wins.
	if got, ok := loadSavedLocal("qwen4-35b-a3b"); !ok || got.ContextWindow != 16384 {
		t.Fatalf("settings lost: %+v %v", got, ok)
	}
	if launch, _ := parseAgentLaunch([]string{"claude", "--local", "inkling-2-mini"}); launch.localModel != "inkling-2-mini" {
		t.Fatalf("named model ignored: %s", launch.localModel)
	}
}

func TestStatusPageOffersTheOtherModelsAndSettingsOnlyOfferServedFormats(t *testing.T) {
	model, plan := testLocalModel(t)
	st := localStatus{model: model, plan: plan, suggested: plan.setting, others: true}
	if h := stripAgentANSI(localStatusHint(st)); !strings.Contains(h, "←→ model") {
		t.Fatalf("no way to switch: %s", h)
	}
	qwen, err := localModel("qwen4-35b-a3b")
	if err != nil {
		t.Fatal(err)
	}
	if p := stripAgentANSI(strings.Join(localSettingsLines(qwen, plan, plan.setting, 0, 0, 0), "\n")); strings.Contains(p, "Weights") {
		t.Fatalf("Qwen4 ships one format:\n%s", p)
	}
	if p := stripAgentANSI(strings.Join(localSettingsLines(model, plan, plan.setting, 0, 0, 0), "\n")); !strings.Contains(p, "Weights") {
		t.Fatalf("Inkling serves two:\n%s", p)
	}
}

func TestRestoreSharingDoesNotPullRemovedWeights(t *testing.T) {
	model, _ := testLocalModel(t)
	if _, err := planLocal(model); err != nil {
		t.Skip(err)
	}
	t.Setenv("HF_HUB_CACHE", t.TempDir())
	t.Setenv("DARI_INFERENCE_SOURCE", t.TempDir())
	cmd := localShareCommand()
	cmd.SetIn(strings.NewReader(""))
	cmd.SetArgs([]string{model.Name, "--pull-runtime"})
	if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "no longer installed") {
		t.Fatalf("expected a missing download, got %v", err)
	}
}
