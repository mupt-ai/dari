package inference

import "testing"

// The launcher and the engine read the same rows; a Mac below the first row
// cannot run the model, and every other Mac gets the largest row it reaches.
func TestSettingsFollowMemory(t *testing.T) {
	models, err := Models()
	if err != nil || len(models) == 0 {
		t.Fatal(models, err)
	}
	m := models[0]
	if _, ok := m.For(16 << 30); ok {
		t.Fatal("16 GB should not run", m.Name)
	}
	if s, _ := m.For(24 << 30); s.ContextWindow != 16384 || s.Warning == "" {
		t.Fatalf("24 GB: %+v", s)
	}
	if s, _ := m.For(32 << 30); s.ContextWindow != 32768 || s.Warning != "" {
		t.Fatalf("32 GB: %+v", s)
	}
	if s, _ := m.For(48 << 30); s.ContextWindow != 65536 {
		t.Fatalf("48 GB: %+v", s)
	}
	if s, _ := m.For(64 << 30); s.ContextWindow != 131072 {
		t.Fatalf("64 GB: %+v", s)
	}
}
