package cli

import (
	"fmt"
	"io"
	"path"
	"strings"

	"github.com/mupt-ai/dari/internal/inference"
)

var localWindows = []int{16384, 32768, 65536, 131072}

func windowName(tokens int) string { return fmt.Sprintf("%dK Tokens", tokens/1024) }

func weightsLabel(w string) string {
	if w == "4bit" {
		return "4-Bit"
	}
	return "Full Precision"
}

// chooseLocalSettings shows this Mac and what we suggest for it, and lets the
// user change either before anything downloads. The picker starts on the
// plan's setting and marks what differs from the suggestion. It returns the
// plan with the chosen setting.
func chooseLocalSettings(in io.Reader, stderr io.Writer, model inference.Model, plan localPlan, suggested inference.Setting) (localPlan, error) {
	session, err := startAgentTUISession(in, stderr)
	if err != nil {
		return plan, err
	}
	defer session.Close()
	window := indexOf(localWindows, plan.setting.ContextWindow)
	localWeights := model.Weights
	weights := indexOf(localWeights, plan.setting.Weights)
	row := 0
	buf := make([]byte, 256)
	for {
		session.render(withHint(localSettingsLines(model, plan, suggested, window, weights, row), agentHintLine("↑↓ move", "←→ change", "enter continue", "esc cancel")))
		n, err := session.file.Read(buf)
		for _, key := range parseAgentPickerKeys(buf[:n]) {
			switch key {
			case "up", "k":
				row = 0
			case "down", "j":
				// A model served in one format has no weights row.
				row = min(1, len(localWeights)-1)
			case "left", "h", "right", "l":
				step := 1
				if key == "left" || key == "h" {
					step = -1
				}
				if row == 0 {
					window = min(max(window+step, 0), len(localWindows)-1)
				} else {
					weights = (weights + step + len(localWeights)) % len(localWeights)
				}
			case "enter":
				plan.setting.ContextWindow, plan.setting.Weights = localWindows[window], localWeights[weights]
				return plan, nil
			case "esc", "quit":
				return plan, errAgentChoiceCanceled
			}
		}
		if err != nil {
			return plan, err
		}
	}
}

func localSettingsLines(model inference.Model, plan localPlan, suggested inference.Setting, window, weights, row int) []string {
	lines := []string{agentPromptLine("Set Up " + path.Base(model.Repository)), ""}
	lines = append(lines, agentDetailLines([]string{"Dari picked these for your Mac. Change them if you like."})...)
	lines = append(lines, "")
	spec := func(label, value string) string {
		return ansiGray + fmt.Sprintf("%-12s", label) + ansiReset + value
	}
	lines = append(lines, agentBox([]string{
		spec("This Mac", strings.TrimPrefix(plan.chip, "Apple ")+" · "+fmt.Sprint(plan.memory>>30)+" GB"),
		spec("Model", fmt.Sprintf("%s · %.1f GB Download", path.Base(model.Repository), model.DownloadGB)),
		spec("We Suggest", windowName(suggested.ContextWindow)+" · "+weightsLabel(suggested.Weights)),
	}, 0, ansiGray)...)
	lines = append(lines, "")
	if suggested.Warning != "" {
		lines = append(lines, "  "+ansiCoral+suggested.Warning+ansiReset, "")
	}
	cursor := func(active bool) string {
		if active {
			return ansiCoral + "❯" + ansiReset + " "
		}
		return "  "
	}
	value := func(text, note string) string {
		out := ansiGray + "‹ " + ansiReset + ansiBold + text + ansiReset + ansiGray + " ›" + ansiReset
		if note != "" {
			out += "  " + note
		}
		return out
	}
	note := func(ok bool, text string) string {
		if ok {
			return ansiGray + "Suggested" + ansiReset
		}
		return ansiCoral + text + ansiReset
	}
	windowNote := note(localWindows[window] <= suggested.ContextWindow, "More than we tested on this Mac")
	if localWindows[window] < suggested.ContextWindow {
		windowNote = ""
	}
	lines = append(lines, cursor(row == 0)+fmt.Sprintf("%-12s", "Context")+value(windowName(localWindows[window]), windowNote))
	if localWeights := model.Weights; len(localWeights) > 1 {
		weightsNote := note(localWeights[weights] == suggested.Weights, "Uses about 3 GB more memory")
		lines = append(lines, cursor(row == 1)+fmt.Sprintf("%-12s", "Weights")+value(weightsLabel(localWeights[weights]), weightsNote))
	}
	return lines
}

func indexOf[T comparable](list []T, v T) int {
	for i, x := range list {
		if x == v {
			return i
		}
	}
	return 0
}
