package cli

import (
	"cmp"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/signal"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/term"
)

// Onboarding prompts take over the terminal's alternate screen, like Codex's
// onboarding, so each step is a clean page. When a prompt is answered the
// terminal returns to its normal screen and a one-line summary is printed
// there, leaving a short checklist behind.

const (
	ansiReset = "\033[0m"
	ansiBold  = "\033[1m"
	ansiDim   = "\033[2m"
	ansiCoral = "\033[38;5;209m"
	ansiCyan  = "\033[38;5;117m"
	ansiGreen = "\033[38;5;114m"
	ansiGray  = "\033[38;5;245m"
	// ansiSilver is a lighter gray, for Dari's mark.
	ansiSilver = "\033[38;5;250m"
	ansiRed    = "\033[38;5;203m"
)

func agentInputIsTerminal(stream any) bool {
	file, ok := stream.(*os.File)
	return ok && term.IsTerminal(int(file.Fd()))
}

// agentStep reports a finished onboarding step.
func agentStep(stderr io.Writer, text string) {
	if agentInputIsTerminal(stderr) {
		agentPrintln(stderr, ansiGreen+"✓"+ansiReset+" "+text)
		return
	}
	agentPrintln(stderr, text)
}

// dropAgentStep takes back the last summary line held for the normal screen
// when it starts with prefix, for a step that was gone back over.
func dropAgentStep(prefix string) {
	agentScreen.mu.Lock()
	defer agentScreen.mu.Unlock()
	for i := len(agentScreen.lines) - 1; i >= 0; i-- {
		if strings.Contains(stripAgentANSI(agentScreen.lines[i]), prefix) {
			agentScreen.lines = slices.Delete(agentScreen.lines, i, i+1)
			return
		}
	}
}

// stripAgentANSI drops color codes from a line.
func stripAgentANSI(line string) string {
	return ansiSGR.ReplaceAllString(line, "")
}

var ansiSGR = regexp.MustCompile("\x1b\\[[0-9;]*m")

// agentScreen keeps onboarding on the alternate screen from its first page to
// its last once held, so answering one prompt never flashes the normal
// screen before the next page draws. Lines printed meanwhile wait until the
// screen is released.
var agentScreen struct {
	held   bool
	active bool
	stderr io.Writer
	// mu guards lines: a page drawn again from the resize or spinner
	// goroutine shows them while a step may be adding one.
	mu      sync.Mutex
	lines   []string
	signals chan os.Signal
}

// holdAgentScreen keeps the alternate screen between pages until
// releaseAgentScreen. Between pages the terminal is back in normal mode, so
// an interrupt there releases the screen before the process exits.
func holdAgentScreen() {
	agentScreen.held = true
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	agentScreen.signals = signals
	go func() {
		if _, ok := <-signals; ok {
			releaseAgentScreen()
			os.Exit(130)
		}
	}()
}

// releaseAgentScreen returns to the normal screen and prints the lines held
// for it.
func releaseAgentScreen() {
	stopAgentSpinner()
	if agentScreen.signals != nil {
		signal.Stop(agentScreen.signals)
		close(agentScreen.signals)
	}
	agentScreen.mu.Lock()
	lines := agentScreen.lines
	agentScreen.lines = nil
	agentScreen.mu.Unlock()
	if agentScreen.active {
		fmt.Fprint(agentScreen.stderr, "\033[?25h\033[?1007l\033[?1049l")
		for _, line := range lines {
			fmt.Fprintln(agentScreen.stderr, line)
		}
	}
	agentScreen.held, agentScreen.active, agentScreen.stderr, agentScreen.signals = false, false, nil, nil
}

// agentPrintln prints an onboarding line, or holds it while the alternate
// screen is showing.
func agentPrintln(stderr io.Writer, line string) {
	if agentScreen.active {
		agentScreen.mu.Lock()
		agentScreen.lines = append(agentScreen.lines, line)
		agentScreen.mu.Unlock()
		return
	}
	fmt.Fprintln(stderr, line)
}

func agentPromptLine(prompt string) string {
	return ansiCoral + "◆" + ansiReset + " " + ansiBold + prompt + ansiReset
}

// agentHintLine is a page's keys on one line, each key bright and what it
// does gray.
func agentHintLine(hints ...string) string {
	parts := make([]string, len(hints))
	for i, hint := range hints {
		key, what, ok := strings.Cut(hint, " ")
		if ok && slices.Contains(agentHintKeys, key) {
			parts[i] = ansiReset + ansiBold + key + ansiReset + ansiGray + " " + what
		} else {
			parts[i] = hint
		}
	}
	return "  " + ansiGray + strings.Join(parts, " · ") + ansiReset + agentKeysMark
}

// agentKeysMark marks a page's line of keys, which goes to the foot of the
// screen. It is an escape sequence with no effect on what shows.
const agentKeysMark = "\033[27m"

// agentHintKeys are the keys agentHintLine brightens.
var agentHintKeys = []string{"↑↓", "←", "→", "enter", "esc", "space", "ctrl+c", "q", "a", "s", "tab"}

// agentCursor fills the two-column gutter under a prompt's ◆, so option text
// lines up with the prompt's other lines.
// agentSpinnerFrames spin while something the user started is still running:
// three dots turning in the middle two rows of the Braille cell, so the
// spinner sits level with the text beside it. (The usual frames use the top
// three rows and ride high.)
var agentSpinnerFrames = []string{"⠴", "⠦", "⠖", "⠲"}

const agentSpinnerInterval = 100 * time.Millisecond

// agentSpinner is the running spinner; agentSpinnerMu guards it, since an
// interrupt can stop it from the signal goroutine.
var (
	agentSpinnerMu sync.Mutex
	agentSpinner   struct{ stop, done chan struct{} }
)

// startAgentSpinner draws a spinner frame through draw every 100ms until
// stopAgentSpinner, starting only once the wait is long enough to notice.
func startAgentSpinner(draw func(frame string)) {
	stopAgentSpinner()
	stop, done := make(chan struct{}), make(chan struct{})
	agentSpinnerMu.Lock()
	agentSpinner.stop, agentSpinner.done = stop, done
	agentSpinnerMu.Unlock()
	go func() {
		defer close(done)
		select {
		case <-stop:
			return
		case <-time.After(150 * time.Millisecond):
		}
		ticker := time.NewTicker(agentSpinnerInterval)
		defer ticker.Stop()
		for i := 0; ; i++ {
			draw(agentSpinnerFrames[i%len(agentSpinnerFrames)])
			select {
			case <-stop:
				return
			case <-ticker.C:
			}
		}
	}()
}

// stopAgentSpinner stops the spinner and waits for its last frame, so the
// next page draws over it.
func stopAgentSpinner() {
	agentSpinnerMu.Lock()
	stop, done := agentSpinner.stop, agentSpinner.done
	agentSpinner.stop, agentSpinner.done = nil, nil
	agentSpinnerMu.Unlock()
	if stop == nil {
		return
	}
	close(stop)
	<-done
}

// showAgentLoading draws a spinner and what is loading on the held screen
// before a command's first page, which then draws over it.
func showAgentLoading(stderr io.Writer, text string) {
	if !agentScreen.held || agentScreen.active {
		return
	}
	fmt.Fprint(stderr, "\033[?1049h\033[?1007h\033[?25l")
	agentScreen.active, agentScreen.stderr = true, stderr
	startAgentSpinner(func(frame string) {
		fmt.Fprint(stderr, "\033[H\033[K\r\n"+agentPageMargin+ansiCoral+frame+ansiReset+" "+ansiGray+text+ansiReset+"\033[K\r\n\033[J")
	})
}

// agentBox draws rows in a rounded box of the given inner width, or the
// widest row's when width is 0, its edge in the given color.
func agentBox(rows []string, width int, edge string) []string {
	return agentBoxWith(rows, width, func(int, int, int, int) string { return edge })
}

// agentBoxWith is agentBox with each edge cell's color from color(x, y, w, h),
// for a box w cells wide and h tall.
func agentBoxWith(rows []string, width int, color func(x, y, w, h int) string) []string {
	if width <= 0 {
		for _, row := range rows {
			width = max(width, ansiVisibleWidth(row))
		}
	}
	// A row too long for the box continues on the next lines, broken where
	// its columns are; only a column too long by itself ends in an ellipsis.
	wrapped := []string{}
	for _, row := range rows {
		wrapped = append(wrapped, wrapColumns(row, width)...)
	}
	w, h := width+4, len(wrapped)+2
	rule := func(y int, left, right string) string {
		var b strings.Builder
		b.WriteString(color(0, y, w, h) + left)
		for x := 1; x < w-1; x++ {
			b.WriteString(color(x, y, w, h) + "─")
		}
		b.WriteString(color(w-1, y, w, h) + right + ansiReset)
		return b.String()
	}
	lines := []string{rule(0, "╭", "╮")}
	for i, row := range wrapped {
		lines = append(lines, color(0, i+1, w, h)+"│"+ansiReset+" "+row+strings.Repeat(" ", max(0, width-ansiVisibleWidth(row)))+" "+color(w-1, i+1, w, h)+"│"+ansiReset)
	}
	return append(lines, rule(h-1, "╰", "╯"))
}

// wrapColumns breaks a row that is wider than width at its column gaps (two
// or more spaces), each later line indented like the row.
func wrapColumns(row string, width int) []string {
	if ansiVisibleWidth(row) <= width {
		return []string{row}
	}
	body := strings.TrimLeft(row, " ")
	indent := row[:len(row)-len(body)]
	clip := func(text string) string {
		if ansiVisibleWidth(text) <= width {
			return text
		}
		return clipANSI(text, max(width-1, 0)) + ansiReset + ansiGray + "…" + ansiReset
	}
	lines, line := []string{}, ""
	for _, column := range columnGaps.Split(body, -1) {
		if column == "" || ansiVisibleWidth(column) == 0 && line != "" {
			line += column
			continue
		}
		if line == "" {
			line = indent + column
		} else if ansiVisibleWidth(line+"  "+column) <= width {
			line += "  " + column
		} else {
			lines = append(lines, clip(line))
			line = indent + column
		}
	}
	return append(lines, clip(line))
}

var columnGaps = regexp.MustCompile(` {2,}`)

func agentCursor(active bool) string {
	if active {
		return ansiCoral + "❯ " + ansiReset
	}
	return "  "
}

type agentTUISession struct {
	file     *os.File
	stderr   io.Writer
	oldState *term.State
	// The terminal's size, 0 when it can't be read. The resize goroutine
	// sets them, so they are atomic.
	cells, rowCount atomic.Int32
	// The last page drawn, drawn again when the terminal is resized.
	mu       sync.Mutex
	subtitle string
	build    func(width int) []string
	resized  chan os.Signal
	// resizeStop ends the resize goroutine; resizeGone is closed when it has.
	resizeStop, resizeGone chan struct{}
}

// agentPageMargin indents every page from the sides of the frame around
// the screen.
const agentPageMargin = "  "

func startAgentTUISession(stdin io.Reader, stderr io.Writer) (*agentTUISession, error) {
	// A new page ends the last one's wait.
	stopAgentSpinner()
	file, ok := stdin.(*os.File)
	if !ok {
		return nil, errors.New("interactive onboarding requires a terminal")
	}
	fd := int(file.Fd())
	oldState, err := term.MakeRaw(fd)
	if err != nil {
		return nil, fmt.Errorf("enter interactive mode: %w", err)
	}
	discardAgentInput(fd)
	session := &agentTUISession{file: file, stderr: stderr, oldState: oldState}
	if w, h, err := term.GetSize(fd); err == nil {
		session.setSize(w, h)
	}
	if !agentScreen.active {
		// The alternate screen, with the mouse wheel sent as arrow keys so it
		// moves the cursor, which scrolls a tall page.
		fmt.Fprint(stderr, "\033[?1049h\033[?1007h")
		agentScreen.active, agentScreen.stderr = true, stderr
	}
	fmt.Fprint(stderr, "\033[?25l")
	// A resized terminal gets the page laid out again for its new size. The
	// size can settle a moment after the signal, so it is read again briefly.
	session.resized = make(chan os.Signal, 1)
	session.resizeStop, session.resizeGone = make(chan struct{}), make(chan struct{})
	notifyResize(session.resized)
	go func() {
		defer close(session.resizeGone)
		for {
			select {
			case <-session.resizeStop:
				return
			case <-session.resized:
			}
			for range 6 {
				select {
				case <-session.resizeStop:
					return
				case <-time.After(50 * time.Millisecond):
				}
				if w, h, err := term.GetSize(fd); err == nil {
					if int(session.cells.Load()) != w || int(session.rowCount.Load()) != h {
						session.setSize(w, h)
						session.draw()
					}
				}
			}
		}
	}()
	return session, nil
}

// setSize records the terminal's size.
func (session *agentTUISession) setSize(w, h int) {
	session.cells.Store(int32(w))
	session.rowCount.Store(int32(h))
}

// termCols and termRows are the terminal's size, 80 by 24 when it can't be
// read.
func (session *agentTUISession) termCols() int {
	if w := int(session.cells.Load()); w > 0 {
		return w
	}
	return 80
}

func (session *agentTUISession) termRows() int {
	if h := int(session.rowCount.Load()); h > 0 {
		return h
	}
	return 24
}

// cols is the width a page has to lay itself out in: the terminal's, less
// the frame's sides and the margins inside them.
func (session *agentTUISession) cols() int {
	return max(session.termCols()-2-2*len(agentPageMargin), 1)
}

// Close returns to the normal screen so the caller can print its summary,
// unless onboarding holds the screen for its next page.
func (session *agentTUISession) Close() {
	// Stop the resize goroutine first, so nothing draws after the screen is
	// given back.
	signal.Stop(session.resized)
	close(session.resizeStop)
	<-session.resizeGone
	_ = term.Restore(int(session.file.Fd()), session.oldState)
	if !agentScreen.held {
		releaseAgentScreen()
	}
}

// agentSubtitle names what the running command is doing, under the
// dari.dev title on each of its pages.
var agentSubtitle = "Setting up your coding agent"

// render draws a page in the frame.
func (session *agentTUISession) render(lines []string) {
	session.renderPage(agentSubtitle, lines)
}

// renderPage draws a page in the frame, with its subtitle under Dari's mark.
func (session *agentTUISession) renderPage(subtitle string, lines []string) {
	session.renderLayout(subtitle, func(int) []string { return lines })
}

// renderLayout draws a page that lays itself out for a width, again whenever
// the terminal is resized.
func (session *agentTUISession) renderLayout(subtitle string, build func(width int) []string) {
	session.mu.Lock()
	session.subtitle, session.build = subtitle, build
	session.mu.Unlock()
	session.draw()
}

// The layout: a frame around the whole screen, in three parts. A header has
// Dari's mark over what the command is doing, and beside it, once there are
// any, the steps finished so far; the page sits under that, two cells in;
// and the page's keys have the frame's last row to themselves.
const (
	// agentHeaderRows is how tall a terminal has to be for the header to sit
	// over a page; a shorter one gets the title in the frame's top edge
	// alone, and the rows go to the page.
	agentHeaderRows = 30
	// agentHeaderSteps is the narrowest the header's column of finished
	// steps gets beside the mark; a narrower terminal has the mark alone.
	agentHeaderSteps = 32
	// agentFooterRows is how tall a terminal has to be for a rule over the
	// keys and a blank row over the page.
	agentFooterRows = 14
)

// draw lays out the last page for the terminal's size and writes every row
// of it. No line runs past the terminal's edge.
func (session *agentTUISession) draw() {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.build == nil {
		return
	}
	cols, rows := session.termCols(), session.termRows()
	inner := max(cols-2, 1) // between the frame's sides
	width := session.cols()
	// A copy: a page drawn from fixed lines is drawn again on resize.
	page := slices.Clone(session.build(width))
	// The keys go to the foot of the frame.
	var keys []string
	if n := len(page); n > 1 && strings.Contains(page[n-1], agentKeysMark) {
		keys, page = []string{page[n-1]}, page[:n-1]
		for len(page) > 0 && strings.TrimSpace(stripAgentANSI(page[len(page)-1])) == "" {
			page = page[:len(page)-1]
		}
	}
	roomy := rows >= agentFooterRows
	fixed := 2 + len(keys) // the frame's top and bottom, and the keys
	if roomy {
		fixed++ // a blank row over the page
		if len(keys) > 0 {
			fixed++ // a rule over the keys
		}
	}
	mark := agentHeaderMark(session.subtitle)
	left := dariLogoWidth() + 8 // the header's column with the mark
	header := rows >= agentHeaderRows
	var steps []string // finished steps, beside the mark
	if header {
		fixed += len(mark) + 1
		if inner-left-1 >= agentHeaderSteps {
			agentScreen.mu.Lock()
			steps = slices.Clone(agentScreen.lines)
			agentScreen.mu.Unlock()
			// The latest, where there are more than the header has rows for.
			steps = steps[max(len(steps)-(len(mark)-2), 0):]
		}
	}
	room := max(rows-fixed, 0)
	// With its keys at the foot, all of a page scrolls; a page that kept
	// them holds them in place under what scrolls.
	body := scrollToFocus(page, room)
	if len(keys) > 0 {
		body = scrollWindow(page, room)
	}
	body = append(body, make([]string, max(room-len(body), 0))...)[:room]

	gray := func(s string) string { return ansiGray + s + ansiReset }
	// rule is a run of the frame's edge with a label set into its start.
	rule := func(cells int, label string) string {
		if label = clipANSI(label, cells-4); cells < 8 || label == "" {
			return strings.Repeat("─", max(cells, 0))
		}
		return "─ " + ansiReset + label + ansiReset + ansiGray + " " + strings.Repeat("─", cells-3-ansiVisibleWidth(label))
	}
	// row is a line between the frame's sides. Its right side is set at the
	// terminal's last column whatever the line's width came to, so a
	// character this terminal draws wider than was counted does not push the
	// frame out of line.
	row := func(line string) string {
		return gray("│") + line + ansiReset + "\033[K" + fmt.Sprintf("\033[%dG", cols) + gray("│")
	}
	center := func(text string, cells int) string {
		text = clipANSI(text, cells)
		pad := max(cells-ansiVisibleWidth(text), 0)
		return strings.Repeat(" ", pad/2) + text + ansiReset + strings.Repeat(" ", pad-pad/2)
	}
	name := ansiCoral + "⑂" + ansiReset + " " + ansiBold + "dari.dev" + ansiReset
	var lines []string
	switch {
	case len(steps) > 0:
		progress := inner - left - 1
		lines = append(lines, gray("╭"+rule(left, name)+ansiGray+"┬"+rule(progress, ansiBold+"Progress")+"╮"))
		for i, l := range mark {
			l = center(l, left) + gray("│")
			if i > 0 && i <= len(steps) {
				l += "  " + clipANSI(steps[i-1], progress-2)
			}
			lines = append(lines, row(l))
		}
		lines = append(lines, gray("├"+strings.Repeat("─", left)+"┴"+strings.Repeat("─", progress)+"┤"))
	case header:
		lines = append(lines, gray("╭"+rule(inner, name)+"╮"))
		for _, l := range mark {
			lines = append(lines, row(center(l, inner)))
		}
		lines = append(lines, gray("├"+strings.Repeat("─", inner)+"┤"))
	default:
		lines = append(lines, gray("╭"+rule(inner, name+ansiGray+" · "+session.subtitle)+"╮"))
	}
	if roomy {
		lines = append(lines, row(""))
	}
	for _, l := range body {
		lines = append(lines, row(agentPageMargin+clipANSI(l, width)))
	}
	if len(keys) > 0 {
		if roomy {
			lines = append(lines, gray("├"+strings.Repeat("─", inner)+"┤"))
		}
		lines = append(lines, row(agentPageMargin+clipANSI(keys[0], width)))
	}
	lines = append(lines, gray("╰"+strings.Repeat("─", inner)+"╯"))
	// Raw mode disables output post-processing, so lines end in \r\n. Nothing
	// is erased after a row's last cell: there the cursor still sits on that
	// cell, and erasing from it would take the frame's side.
	_, _ = session.stderr.Write([]byte("\033[H" + strings.Join(lines, "\r\n")))
}

// agentHeaderMark is the header's lines: Dari's mark, and under it what the
// command is doing.
func agentHeaderMark(subtitle string) []string {
	lines := []string{""}
	for _, l := range dariLogo {
		lines = append(lines, ansiSilver+padRight(l, dariLogoWidth())+ansiReset)
	}
	return append(lines, "", ansiGray+subtitle+ansiReset, "")
}

// agentFocusMark marks the lines scrolling keeps in view: the option under
// the cursor. It is an escape sequence with no effect on what shows.
const agentFocusMark = "\033[28m"

// scrollToFocus fits a page taller than rows by showing the part around the
// marked lines, keeping its last line (the key hints) and saying what is
// above and below.
func scrollToFocus(page []string, rows int) []string {
	if rows < 4 || len(page) <= rows {
		return page
	}
	// The keys at the bottom stay put: the lines after the last blank line,
	// when there are only a few.
	split := len(page) - 1
	for i := len(page) - 1; i > 0 && i >= len(page)-6; i-- {
		if strings.TrimSpace(stripAgentANSI(page[i])) == "" {
			split = i + 1
			break
		}
	}
	body, keys := page[:split], page[split:]
	if rows-2-len(keys) < 1 {
		return page[len(page)-rows:]
	}
	return append(scrollWindow(body, rows-len(keys)), keys...)
}

// scrollWindow fits lines taller than rows by showing the part around the
// marked ones, with a line above and below saying whether more is there.
func scrollWindow(body []string, rows int) []string {
	if len(body) <= rows {
		return body
	}
	window := rows - 2
	if window < 1 {
		return body[:max(rows, 0)]
	}
	first, last := -1, -1
	for i, line := range body {
		if strings.Contains(line, agentFocusMark) {
			if first < 0 {
				first = i
			}
			last = i
		}
	}
	start := 0
	if first >= 0 {
		// The focus and a line of what follows it, starting no lower than
		// the focus itself.
		start = min(max(last+2-window, 0), first)
	}
	start = min(start, len(body)-window)
	above, below := "", ""
	if start > 0 {
		above = ansiGray + "  ↑ more" + ansiReset
	}
	if start+window < len(body) {
		below = ansiGray + "  ↓ more" + ansiReset
	}
	shown := append([]string{above}, body[start:start+window]...)
	return append(shown, below)
}

// clipANSI cuts a styled line to width visible cells, keeping its escape
// sequences.
func clipANSI(line string, width int) string {
	if width <= 0 || ansiVisibleWidth(line) <= width {
		return line
	}
	var out strings.Builder
	visible := 0
	for i := 0; i < len(line); {
		if line[i] == '\033' {
			j := i + 1
			if j < len(line) && line[j] == ']' {
				// OSC, through its ST.
				for j < len(line) && !(line[j] == '\\' && line[j-1] == '\033') {
					j++
				}
			} else {
				for j < len(line) && !((line[j] >= 'A' && line[j] <= 'Z') || (line[j] >= 'a' && line[j] <= 'z')) {
					j++
				}
			}
			j = min(j+1, len(line))
			out.WriteString(line[i:j])
			i = j
			continue
		}
		r, size := utf8.DecodeRuneInString(line[i:])
		if visible >= width {
			i += size
			continue
		}
		out.WriteRune(r)
		visible++
		i += size
	}
	return out.String()
}

// clipText shortens plain text to width cells, marking the cut with an
// ellipsis.
// wrapWords breaks text into lines of at most width cells, at its spaces.
func wrapWords(text string, width int) []string {
	lines, line := []string{}, ""
	for _, word := range strings.Fields(text) {
		if line != "" && len([]rune(line))+1+len([]rune(word)) > width {
			lines = append(lines, line)
			line = word
			continue
		}
		if line != "" {
			line += " "
		}
		line += word
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

func clipText(text string, width int) string {
	if width < 1 {
		return ""
	}
	if len(text) <= width {
		return text
	}
	if width == 1 {
		return "…"
	}
	return text[:width-1] + "…"
}

// ansiVisibleWidth counts printable cells, skipping CSI sequences and OSC
// hyperlinks.
func ansiVisibleWidth(s string) int {
	width, escape, osc := 0, false, false
	for i, r := range s {
		switch {
		case osc:
			if r == '\\' && i > 0 && s[i-1] == '\033' {
				osc = false
			}
		case escape:
			if r == ']' && i > 0 && s[i-1] == '\033' {
				escape, osc = false, true
			} else if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') {
				escape = false
			}
		case r == '\033':
			escape = true
		default:
			width++
		}
	}
	return width
}

func parseAgentPickerKeys(raw []byte) []string {
	keys := []string{}
	for i := 0; i < len(raw); {
		if raw[i] == 0x1b && i+2 < len(raw) && raw[i+1] == '[' {
			switch raw[i+2] {
			case 'A':
				keys = append(keys, "up")
			case 'B':
				keys = append(keys, "down")
			case 'C':
				keys = append(keys, "right")
			case 'D':
				keys = append(keys, "left")
			}
			i += 3
			continue
		}
		switch raw[i] {
		case '\r', '\n':
			keys = append(keys, "enter")
		case 0x1b:
			keys = append(keys, "esc")
		case ' ':
			keys = append(keys, " ")
		case 'q', 'Q', 0x03:
			keys = append(keys, "quit")
		case 'k', 'j', 'h', 'l', 'a', 's', '1', '2', '3', '4', '5', '6', '7', '8', '9':
			keys = append(keys, string(raw[i]))
		}
		i++
	}
	return keys
}

type agentChoiceOption struct {
	label string
	note  string
	// description explains the option on its own line below it.
	description string
	// done replaces the prompt once this option is chosen; empty prints
	// nothing.
	done string
	// heading starts a group of options with a bold title; gap starts one
	// with only a blank line.
	heading string
	gap     bool
	// details are lines shown under the option, such as a plan's usage.
	details []string
	// boxed draws a rounded box around the option and its details.
	boxed bool
	// busy is a spinner frame shown in place of the number while the
	// option's action runs.
	busy string
}

// runAgentChoiceTUI asks one question, with optional detail lines between the
// prompt and its options. Arrow keys and Enter choose, as does typing an
// option's number.
// runAgentChoiceTUI is a page nested in another: esc goes back to it, which
// the caller sees as errAgentChoiceCanceled.
func runAgentChoiceTUI(stdin io.Reader, stderr io.Writer, prompt string, details []string, options []agentChoiceOption) (int, error) {
	return runAgentChoicePage(stdin, stderr, prompt, nil, details, options, "esc back")
}

// runAgentRootChoiceTUI is a command's first page, which esc closes.
func runAgentRootChoiceTUI(stdin io.Reader, stderr io.Writer, prompt string, details []string, options []agentChoiceOption) (int, error) {
	return runAgentChoicePage(stdin, stderr, prompt, nil, details, options, "esc close")
}

func runAgentChoicePage(stdin io.Reader, stderr io.Writer, prompt string, summary, details []string, options []agentChoiceOption, escHint string) (int, error) {
	return runAgentChoicePageRefreshing(stdin, stderr, prompt, summary, details, options, escHint, agentChoiceRefresh{})
}

func runAgentChoicePageRefreshing(stdin io.Reader, stderr io.Writer, prompt string, summary, details []string, options []agentChoiceOption, escHint string, refresh agentChoiceRefresh) (int, error) {
	return runAgentChoicePageTimed(stdin, stderr, prompt, summary, details, options, escHint, refresh, agentAutoPick{})
}

// agentChoiceRefresh changes a page's display, not its choices. render does
// not mutate its inputs. An empty frame means the refresh has finished.
type agentChoiceRefresh struct {
	ready   <-chan struct{}
	animate bool
	render  func(summary []string, options []agentChoiceOption, frame string) ([]string, []agentChoiceOption)
}

// agentAutoPick chooses an option by itself once after passes without a key,
// so a page nobody is at never holds up what follows it. A key stops it.
type agentAutoPick struct {
	after  time.Duration
	choice int
}

func runAgentChoicePageTimed(stdin io.Reader, stderr io.Writer, prompt string, summary, details []string, options []agentChoiceOption, escHint string, refresh agentChoiceRefresh, auto agentAutoPick) (int, error) {
	if len(options) == 0 {
		return 0, errors.New("interactive selection has no options")
	}
	session, err := startAgentTUISession(stdin, stderr)
	if err != nil {
		return 0, err
	}
	// left is the whole seconds until auto chooses, 0 once it will not.
	deadline := time.Now().Add(auto.after)
	left := int(auto.after / time.Second)
	draw := func(cursor int, frame string) {
		details := details
		if left > 0 {
			details = append(slices.Clone(details), fmt.Sprintf("Continuing in %ds", left))
		}
		session.renderLayout(agentSubtitle, func(width int) []string {
			rows, shown := summary, options
			select {
			case <-refresh.ready:
				rows, shown = refresh.render(rows, shown, "")
			default:
				if refresh.animate {
					index := time.Now().UnixMilli() / agentSpinnerInterval.Milliseconds() % int64(len(agentSpinnerFrames))
					rows, shown = refresh.render(rows, shown, agentSpinnerFrames[index])
				}
			}
			if frame != "" {
				shown = slices.Clone(shown)
				shown[cursor].busy = frame
			}
			return agentChoiceLines(prompt, rows, details, shown, cursor, escHint, width)
		})
	}
	choice, err := func() (int, error) {
		defer session.Close()
		if refresh.ready != nil {
			stop, done := make(chan struct{}), make(chan struct{})
			go func() {
				defer close(done)
				var ticks <-chan time.Time
				if refresh.animate {
					ticker := time.NewTicker(agentSpinnerInterval)
					defer ticker.Stop()
					ticks = ticker.C
				}
				for {
					select {
					case <-refresh.ready:
						session.draw()
						return
					case <-ticks:
						session.draw()
					case <-stop:
						return
					}
				}
			}()
			// Stop before handing the screen (and input) to the chosen action.
			defer func() { close(stop); <-done }()
		}
		cursor := 0
		wrap := escHint != "esc close"
		buf := make([]byte, 256)
		for {
			draw(cursor, "")
			var raw []byte
			var readErr error
			if left > 0 {
				raw, readErr = pollLoginInput(session.file, 250*time.Millisecond)
				if len(raw) == 0 && readErr == nil {
					if left = int(math.Ceil(time.Until(deadline).Seconds())); left <= 0 {
						return auto.choice, nil
					}
					continue
				}
				left = 0
			} else {
				var n int
				n, readErr = session.file.Read(buf)
				raw = buf[:n]
			}
			for _, key := range parseAgentPickerKeys(raw) {
				switch key {
				// A command's first page stops at its ends: it is the tall one,
				// and jumping from one end to the other is hard to follow.
				case "up", "k":
					if cursor > 0 {
						cursor--
					} else if wrap {
						cursor = len(options) - 1
					}
				case "down", "j":
					if cursor < len(options)-1 {
						cursor++
					} else if wrap {
						cursor = 0
					}
				case "enter":
					return cursor, nil
				case "esc":
					return 0, errAgentChoiceCanceled
				case "quit":
					return 0, errAgentQuit
				default:
					if index := int(key[0] - '1'); len(key) == 1 && index >= 0 && index < len(options) {
						return index, nil
					}
				}
			}
			if readErr != nil {
				return 0, fmt.Errorf("read selection: %w", readErr)
			}
		}
	}()
	if err == nil && options[choice].done != "" {
		agentStep(stderr, options[choice].done)
	}
	// While what was chosen runs, a spinner stands in for its number, until
	// the next page draws or the screen is given back.
	if err == nil && agentScreen.held {
		startAgentSpinner(func(frame string) {
			draw(choice, frame)
		})
	}
	return choice, err
}

// Every page has the same shape:
//
//	◆ Title
//	  detail lines, gray, right under the title
//
//	  the page's body: options, an input, a code
//	  a red line saying what went wrong, when something did
//
//	  key hints
//
// agentDetailLines sets a page's detail lines under its title: plain text in
// gray at the page's indent, and lines that bring their own indent as they
// are. Blank lines at the end go; the page puts its one blank line itself.
func agentDetailLines(details []string) []string {
	lines := make([]string, 0, len(details))
	for _, line := range details {
		if line != "" && !strings.HasPrefix(line, "  ") {
			line = "  " + ansiGray + line + ansiReset
		}
		lines = append(lines, line)
	}
	for len(lines) > 0 && strings.TrimSpace(stripAgentANSI(lines[len(lines)-1])) == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// withHint ends a page with one blank line and its key hints.
func withHint(lines []string, hint string) []string {
	for len(lines) > 0 && strings.TrimSpace(stripAgentANSI(lines[len(lines)-1])) == "" {
		lines = lines[:len(lines)-1]
	}
	return append(lines, "", hint)
}

func agentChoiceLines(prompt string, summary, details []string, options []agentChoiceOption, cursor int, escHint string, width int) []string {
	// A page whose options are grouped under headings may have no title.
	lines := []string{}
	if prompt != "" {
		lines = append(lines, agentPromptLine(prompt))
	}
	details = agentDetailLines(details)
	// Boxes shrink to fit a narrow terminal: 4 cells go to their edges.
	fit := func(inner int) int {
		if width > 0 {
			return max(min(inner, width-4), 8)
		}
		return inner
	}
	if len(summary) > 0 {
		inner := 0
		for _, row := range summary {
			inner = max(inner, ansiVisibleWidth(row))
		}
		lines = append(lines, agentBox(slices.Clone(summary), fit(inner), ansiGray)...)
	}
	lines = append(lines, details...)
	// One blank line before the options; a heading brings its own.
	if len(lines) > 0 && len(options) > 0 && options[0].heading == "" {
		lines = append(lines, "")
	}
	headings := []int{}
	// Boxed options share one width, the widest of them.
	boxWidth := 0
	for index, option := range options {
		if option.boxed {
			number := len(fmt.Sprintf("[%d] ", index+1))
			boxWidth = max(boxWidth, number+ansiVisibleWidth(option.label))
			for _, detail := range option.details {
				boxWidth = max(boxWidth, number+ansiVisibleWidth(strings.TrimPrefix(detail, "  ")))
			}
		}
	}
	for index, option := range options {
		if option.heading != "" {
			if len(lines) > 0 && lines[len(lines)-1] != "" {
				lines = append(lines, "")
			}
			// The rule is drawn once the page's width is known.
			headings = append(headings, len(lines))
			lines = append(lines, option.heading, "")
		} else if option.gap {
			lines = append(lines, "")
		}
		// The number under the cursor takes the cursor's color.
		number := fmt.Sprintf("[%d]", index+1)
		numberWidth := len(number)
		if option.busy != "" {
			number = strings.Repeat(" ", (numberWidth-1)/2) + option.busy + strings.Repeat(" ", numberWidth/2)
		}
		label := number + " " + option.label
		if index == cursor {
			label = ansiCoral + number + ansiReset + " " + ansiBold + option.label + ansiReset
		}
		if option.boxed {
			// The box holds its number, in line with the other numbers; the box
			// under the cursor takes the cursor's color in place of the ❯.
			edge := ansiGray
			if index == cursor {
				edge = ansiCoral
			}
			indent := strings.Repeat(" ", numberWidth+1)
			// What wraps of the first row continues under the label, not the number.
			first := wrapColumns(label, fit(boxWidth))
			rows := []string{first[0]}
			for _, more := range first[1:] {
				rows = append(rows, indent+more)
			}
			for _, detail := range option.details {
				rows = append(rows, indent+strings.TrimPrefix(detail, "  "))
			}
			box := agentBox(rows, fit(boxWidth), edge)
			if index == cursor {
				// The whole box is what scrolling keeps in view.
				box[0] += agentFocusMark
				box[len(box)-1] += agentFocusMark
			}
			lines = append(lines, box...)
			continue
		}
		line := agentCursor(index == cursor) + label
		if index == cursor {
			line += agentFocusMark
		}
		if option.note != "" {
			line += "  " + ansiGreen + option.note + ansiReset
		}
		lines = append(lines, line)
		if option.description != "" {
			// The description starts under the label, past the cursor and the
			// number, and wraps within the page.
			indent := strings.Repeat(" ", 2+numberWidth+1)
			room := 1 << 20
			if width > 0 {
				room = max(width-len(indent), 20)
			}
			for _, text := range wrapWords(option.description, room) {
				lines = append(lines, indent+ansiGray+text+ansiReset)
			}
			// Options with a description are set apart from the next.
			lines = append(lines, "")
		}
		for _, detail := range option.details {
			lines = append(lines, "    "+detail)
		}
	}
	// Each heading's rule runs to the right edge of the widest line.
	ruleEnd := 0
	for i, line := range lines {
		if !slices.Contains(headings, i) {
			ruleEnd = max(ruleEnd, ansiVisibleWidth(line))
		}
	}
	if width > 0 {
		ruleEnd = min(ruleEnd, width)
	}
	for _, i := range headings {
		title := agentPromptLine(lines[i])
		lines[i] = title + " " + ansiGray + strings.Repeat("─", max(3, ruleEnd-ansiVisibleWidth(title)-1)) + ansiReset
	}
	return withHint(lines, agentHintLine("↑↓ move", "enter confirm", escHint))
}

func agentOpenedLine(provider agentSubscriptionProvider, opened bool) string {
	if opened {
		return "  " + ansiGray + "Opened in your browser. If it didn't open:" + ansiReset
	}
	return "  " + ansiGray + "Sign in at:" + ansiReset
}

// agentURLLines wraps a URL inside the prompt's indent, preferring to break
// between query parameters. Each piece links to the whole URL, so it stays
// clickable across the breaks.
func agentURLLines(url string, width int) []string {
	const indent = "  "
	per := width - len(indent) - 1
	if per <= 0 {
		per = len(url)
	}
	lines := []string{}
	for _, piece := range wrapURL(url, per) {
		lines = append(lines, indent+"\033]8;;"+url+"\033\\"+ansiCyan+piece+ansiReset+"\033]8;;\033\\")
	}
	return lines
}

// wrapURL splits url into pieces of at most per bytes, starting a new piece at
// a query separator whenever one is in reach.
func wrapURL(url string, per int) []string {
	pieces := []string{}
	for rest := url; rest != ""; {
		if len(rest) <= per {
			pieces = append(pieces, rest)
			break
		}
		cut := strings.LastIndexByte(rest[:per+1], '&')
		if cut <= 0 {
			cut = per
		}
		pieces = append(pieces, rest[:cut])
		rest = rest[cut:]
	}
	return pieces
}

func agentOAuthLines(provider agentSubscriptionProvider, authorizationURL string, opened bool, value string, width int) []string {
	lines := []string{agentPromptLine("Connect " + provider.name), agentOpenedLine(provider, opened)}
	lines = append(lines, agentURLLines(authorizationURL, width)...)
	prompt, placeholder := "Paste the code "+provider.vendor+" shows:", "code#state"
	if provider.pastedKey {
		prompt, placeholder = "Paste your "+provider.name+" key:", "key"
	}
	lines = append(lines,
		"",
		"  "+ansiGray+prompt+ansiReset,
		agentCursor(true)+inputDisplay(value, width, placeholder),
	)
	return withHint(lines, agentHintLine("enter submit", "esc back"))
}

func runAgentCodeInputTUI(
	provider agentSubscriptionProvider,
	stdin io.Reader,
	stderr io.Writer,
	authorizationURL string,
	opened bool,
) (string, error) {
	session, err := startAgentTUISession(stdin, stderr)
	if err != nil {
		return "", err
	}
	defer session.Close()

	input := agentCodeInputState{}
	buf := make([]byte, 256)
	for {
		session.render(agentOAuthLines(provider, authorizationURL, opened, input.value, session.cols()))
		n, readErr := session.file.Read(buf)
		if n == 1 && buf[0] == 0x1b {
			return "", errAgentChoiceCanceled
		}
		submitted, canceled := input.update(buf[:n])
		if canceled {
			return "", fmt.Errorf("%s authorization canceled", provider.name)
		}
		if submitted && strings.TrimSpace(input.value) != "" {
			return input.value, nil
		}
		if readErr != nil {
			return "", fmt.Errorf("read %s authorization code: %w", provider.name, readErr)
		}
	}
}

// runAgentDeviceCodeTUI shows the device code until the user confirms they
// approved it and complete reports anything other than a pending approval.
func runAgentDeviceCodeTUI(
	provider agentSubscriptionProvider,
	stdin io.Reader,
	stderr io.Writer,
	authorizationURL string,
	userCode string,
	opened bool,
	complete func() (pending bool, err error),
) error {
	session, err := startAgentTUISession(stdin, stderr)
	if err != nil {
		return err
	}
	defer session.Close()

	status := agentHintLine("enter after approving", "esc back")
	buf := make([]byte, 256)
	for {
		lines := []string{agentPromptLine("Connect " + provider.name), agentOpenedLine(provider, opened)}
		lines = append(lines, agentURLLines(authorizationURL, session.cols())...)
		session.render(withHint(append(lines,
			"",
			"  "+ansiGray+"Enter this code:"+ansiReset+"  "+ansiCoral+ansiBold+userCode+ansiReset,
		), status))
		n, readErr := session.file.Read(buf)
		for _, key := range parseAgentPickerKeys(buf[:n]) {
			switch key {
			case "esc":
				return errAgentChoiceCanceled
			case "quit":
				return fmt.Errorf("%s authorization canceled", provider.name)
			case "enter":
				pending, err := complete()
				if !pending {
					return err
				}
				status = agentHintLine("Still waiting for approval. Press enter to check again", "esc back")
			}
		}
		if readErr != nil {
			return fmt.Errorf("read %s approval: %w", provider.name, readErr)
		}
	}
}

// runAgentSecretInputTUI is a page that reads a secret without showing it.
// Enter passes it to submit, whose error is shown on the page for another
// try; esc leaves without one. It reports whether submit succeeded.
func runAgentSecretInputTUI(stdin io.Reader, stderr io.Writer, title string, details []string, submit func(string) error) (bool, error) {
	return runAgentTextInputTUI(stdin, stderr, title, details, "", submit)
}

// runAgentTextInputTUI is runAgentSecretInputTUI for any value: with a
// placeholder it shows what is typed, and without one it masks it.
func runAgentTextInputTUI(stdin io.Reader, stderr io.Writer, title string, details []string, placeholder string, submit func(string) error) (bool, error) {
	session, err := startAgentTUISession(stdin, stderr)
	if err != nil {
		return false, err
	}
	defer session.Close()

	input := agentCodeInputState{}
	status := ""
	buf := make([]byte, 4096)
	page := func(cursor string) []string {
		lines := append([]string{agentPromptLine(title)}, agentDetailLines(details)...)
		lines = append(lines, "")
		display := secretDisplay(input.value, session.cols())
		if placeholder != "" {
			display = inputDisplay(input.value, session.cols(), placeholder)
		}
		lines = append(lines, cursor+display)
		if status != "" {
			lines = append(lines, "  "+ansiRed+status+ansiReset)
		}
		return withHint(lines, agentHintLine("enter save", "esc back"))
	}
	for {
		session.render(page(agentCursor(true)))
		n, readErr := session.file.Read(buf)
		// A lone escape byte is the esc key; arrows and other keys arrive as
		// longer sequences in one read.
		if n == 1 && buf[0] == 0x1b {
			return false, nil
		}
		submitted, canceled := input.update(buf[:n])
		if canceled {
			return false, nil
		}
		if submitted {
			value := strings.TrimSpace(input.value)
			if value == "" {
				status = "Enter a value, or esc to go back."
				continue
			}
			// A spinner stands in for the cursor while the value is saved.
			status = ""
			startAgentSpinner(func(frame string) { session.render(page(ansiCoral + frame + " " + ansiReset)) })
			err := submit(value)
			stopAgentSpinner()
			if err != nil {
				status = err.Error()
				continue
			}
			return true, nil
		}
		if readErr != nil {
			return false, readErr
		}
	}
}

// secretDisplay masks a secret, keeping its length visible up to the width.
func secretDisplay(value string, width int) string {
	if value == "" {
		return ansiDim + "Paste your API key" + ansiReset
	}
	return ansiCyan + strings.Repeat("•", min(len(value), max(width-6, 8))) + ansiReset
}

type agentCodeInputState struct {
	value  string
	escape bool
	csi    bool
}

func (input *agentCodeInputState) update(raw []byte) (bool, bool) {
	for _, value := range raw {
		if input.escape {
			if input.csi {
				if isTerminalEscapeFinal(value) {
					input.escape = false
					input.csi = false
				}
				continue
			}
			input.escape = false
			if value == '[' {
				input.escape = true
				input.csi = true
				continue
			}
		}
		if value == 0x1b {
			input.escape = true
			continue
		}
		switch value {
		case '\r', '\n':
			return true, false
		case 0x03:
			return false, true
		case 0x08, 0x7f:
			if len(input.value) > 0 {
				input.value = input.value[:len(input.value)-1]
			}
		default:
			if value >= 0x20 && value <= 0x7e {
				input.value += string(value)
			}
		}
	}
	return false, false
}

func isTerminalEscapeFinal(value byte) bool {
	return (value >= 'A' && value <= 'Z') || (value >= 'a' && value <= 'z') || value == '~'
}

func inputDisplay(input string, width int, placeholder string) string {
	if input == "" {
		if width > 0 {
			placeholder = clipText(placeholder, width-6)
		}
		return ansiDim + placeholder + ansiReset
	}
	available := width - 6
	if available <= 0 || len(input) <= available {
		return ansiCyan + input + ansiReset
	}
	return ansiGray + "…" + ansiReset + ansiCyan + input[len(input)-available+1:] + ansiReset
}

// errAgentWantsAutorouting is the model picker's answer when the user asks
// for the Autorouting plan instead of choosing.
var errAgentWantsAutorouting = errors.New("autorouting requested")

// errAgentChoiceCanceled is Esc on a choice; a page nested in another treats
// it as going back.
var errAgentChoiceCanceled = errors.New("agent onboarding canceled")

// errAgentQuit is q or ctrl+c on a choice, which leaves the whole command.
var errAgentQuit = errors.New("agent onboarding canceled")

func runAgentPicker(
	stdin io.Reader,
	stderr io.Writer,
	title string,
	note []string,
	offerAutorouting bool,
	models []agentModel,
	defaults []string,
	currentLevels map[string][]string,
	recommendedLevels map[string][]string,
	sources map[string][]agentModelSource,
) ([]agentModelChoice, error) {
	p := newAgentPickerState(models, defaults, currentLevels, recommendedLevels, sources)
	if len(p.rows) == 0 {
		return nil, errors.New("no managed-key models are available")
	}
	choices, err := runAgentPickerState(stdin, stderr, title, note, offerAutorouting, p)
	if err == nil {
		agentStep(stderr, "Models: "+agentPickerSummary(p))
	}
	return choices, err
}

// runAgentPickerState runs the picker on p until it is continued or left.
func runAgentPickerState(stdin io.Reader, stderr io.Writer, title string, note []string, offerAutorouting bool, p *agentPickerState) ([]agentModelChoice, error) {
	session, err := startAgentTUISession(stdin, stderr)
	if err != nil {
		return nil, err
	}
	defer session.Close()
	buf := make([]byte, 256)
	for {
		// A resize lays the page out again for its new width, under the
		// session's lock, which key handling takes too: both touch p.
		session.renderLayout(agentSubtitle, func(width int) []string {
			p.width = width
			return agentPickerLines(title, note, p)
		})
		n, readErr := session.file.Read(buf)
		for _, key := range parseAgentPickerKeys(buf[:n]) {
			if key == "a" && offerAutorouting {
				return nil, errAgentWantsAutorouting
			}
			session.mu.Lock()
			done, canceled := p.handleKey(key)
			session.mu.Unlock()
			if canceled && p.quit {
				return nil, errAgentQuit
			}
			if canceled {
				return nil, errAgentChoiceCanceled
			}
			if done {
				return p.choices(), nil
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil, errors.New("model selection canceled")
			}
			return nil, fmt.Errorf("read selection: %w", readErr)
		}
	}
}

// agentPickerVisibleRows leaves room for the prompt, hints, and a level list.
func agentPickerSummary(p *agentPickerState) string {
	names := []string{}
	for _, row := range p.rows {
		if row.selected {
			names = append(names, row.model.DisplayName)
		}
	}
	if len(names) > 3 {
		return strings.Join(names[:3], ", ") + fmt.Sprintf(" +%d more", len(names)-3)
	}
	return strings.Join(names, ", ")
}

// agentModelMaker is the picker heading a model sits under: who made it, as
// the model catalog names it, not who serves it. A model the catalog does
// not know falls back to its ID's namespace.
func agentModelMaker(model agentModel) string {
	return cmp.Or(model.Maker, providerOf(model.ID))
}

// agentPickerLines draws the model picker's page: the models and their
// thinking levels, or how each chosen model is paid for.
func agentPickerLines(title string, note []string, p *agentPickerState) []string {
	if p.paying {
		return agentPayingLines(title, note, p)
	}
	lines := []string{agentPromptLine(title)}
	// The note starts where the title's text does, past the ◆.
	for _, line := range note {
		lines = append(lines, "  "+ansiGray+line+ansiReset)
	}
	items := p.items()
	focus := items[min(max(p.cursor, 0), len(items)-1)]
	// A recommended model's circle is green; its thinking levels come last
	// on its line, so their length shifts nothing.
	nameWidth := 0
	for _, row := range p.rows {
		nameWidth = max(nameWidth, len([]rune(row.model.DisplayName)))
	}
	// Where the thinking levels start, which an open model's choices line up
	// under.
	levelColumn := 2 + 2 + nameWidth + 3
	maker := ""
	for i, row := range p.rows {
		if agentModelMaker(row.model) != maker {
			maker = agentModelMaker(row.model)
			lines = append(lines, "", "  "+ansiBold+maker+ansiReset, "")
		}
		focused := item(focus, "model", i, 0)
		name := padRight(row.model.DisplayName, nameWidth)
		switch {
		case focused:
			name = ansiBold + name + ansiReset
		case !row.selected:
			name = ansiGray + name + ansiReset
		}
		open := " "
		if len(row.levelOpts) > 1 {
			open = ansiGray + "▸" + ansiReset
			if i == p.open {
				open = ansiGray + "▾" + ansiReset
			}
		}
		levels := cmp.Or(strings.Join(row.checkedLevels(), ", "), "default")
		line := agentCursor(focused) + agentPickerCircle(row.selected, len(row.recommended) > 0, !row.usesRecommended()) + " " + name + " " + open + " " + ansiCyan + levels + ansiReset
		lines = append(lines, agentFocused(line, focused))
		if i != p.open {
			continue
		}
		// The open model's levels, between two short rules under its own.
		width := 0
		for _, level := range row.levelOpts {
			width = max(width, len(level))
		}
		rule := strings.Repeat(" ", levelColumn-2) + ansiGray + strings.Repeat("─", width+2) + ansiReset
		lines = append(lines, rule)
		for j, level := range row.levelOpts {
			focused := item(focus, "level", i, j)
			label := level
			if focused {
				label = ansiBold + label + ansiReset
			}
			lines = append(lines, agentFocused(strings.Repeat(" ", levelColumn-4)+agentCursor(focused)+agentPickerCircle(row.checked[level], row.recommended[level], false)+" "+label, focused))
		}
		lines = append(lines, rule)
	}
	return append(lines, agentPickerFooter(p, focus, "Continue →", "↑↓ move", "enter select", "→ thinking levels", "← close", "esc back")...)
}

// agentPayingLines is the picker's second page: each chosen model that can
// be paid for more than one way, with its choices on its line. A template's
// picker shows every model, and its title and note.
func agentPayingLines(title string, note []string, p *agentPickerState) []string {
	lines := []string{agentPromptLine("How Should Each Model Be Paid For?")}
	if p.fixed {
		lines = []string{agentPromptLine(title)}
		for _, line := range note {
			lines = append(lines, "  "+ansiGray+line+ansiReset)
		}
	}
	items := p.items()
	focus := items[min(max(p.cursor, 0), len(items)-1)]
	shown := []int{}
	for i, row := range p.rows {
		if row.selected && (len(row.sources) > 1 || p.fixed) {
			shown = append(shown, i)
		}
	}
	// Choices line up in columns across the models.
	nameWidth, choiceWidths := 0, []int{}
	for _, i := range shown {
		nameWidth = max(nameWidth, len([]rune(p.rows[i].model.DisplayName)))
		for j, source := range p.rows[i].sources {
			if j == len(choiceWidths) {
				choiceWidths = append(choiceWidths, 0)
			}
			choiceWidths[j] = max(choiceWidths[j], len([]rune(source.label)))
		}
	}
	// A template's few models read as one list, in the template's order.
	if p.fixed {
		lines = append(lines, "")
	}
	maker := ""
	for _, i := range shown {
		row := p.rows[i]
		if !p.fixed && agentModelMaker(row.model) != maker {
			maker = agentModelMaker(row.model)
			lines = append(lines, "", "  "+ansiBold+maker+ansiReset, "")
		}
		focused := focus == agentPickerItem{kind: "source", row: i}
		name := padRight(row.model.DisplayName, nameWidth)
		if focused {
			name = ansiBold + name + ansiReset
		}
		choices := []string{}
		for j, source := range row.sources {
			label := padRight(source.label, choiceWidths[j])
			dot := ansiGray + "○ " + label + ansiReset
			if source.action() {
				dot = ansiGray + "+ " + label + ansiReset
			}
			if j == row.source {
				dot = ansiCoral + "●" + ansiReset + " " + label
			}
			choices = append(choices, dot)
		}
		// Choices that don't fit the page continue on the next line, under
		// the first choice.
		lead := agentCursor(focused) + name + "   "
		indent := strings.Repeat(" ", ansiVisibleWidth(lead))
		line := lead
		for j, choice := range choices {
			if j > 0 && p.width > 0 && ansiVisibleWidth(line)+3+ansiVisibleWidth(choice) > p.width {
				lines = append(lines, agentFocused(strings.TrimRight(line, " "), focused))
				line = indent
			} else if j > 0 {
				line += "   "
			}
			line += choice
		}
		lines = append(lines, agentFocused(line, focused))
		if row.note != "" {
			lines = append(lines, "    "+ansiGray+row.note+ansiReset, "")
		}
	}
	if p.fixed {
		if lines[len(lines)-1] == "" {
			lines = lines[:len(lines)-1]
		}
		return append(lines, agentPickerFooter(p, focus, "Continue →", "↑↓ move", "← → choose", "enter connect / add", "esc quit")...)
	}
	return append(lines, agentPickerFooter(p, focus, "Continue →", "↑↓ move", "← → choose", "esc back")...)
}

// agentPickerFooter is the picker's Continue line, its warning, and its keys.
func agentPickerFooter(p *agentPickerState, focus agentPickerItem, label string, hints ...string) []string {
	// Continue reads as a button: bold, and in the cursor's color under it.
	focused := focus.kind == "continue"
	label = ansiBold + label + ansiReset
	if focused {
		label = ansiBold + ansiCoral + strings.TrimPrefix(label, ansiBold)
	}
	lines := []string{"", agentFocused(agentCursor(focused)+label, focused)}
	if p.warning != "" {
		lines = append(lines, "  "+ansiRed+p.warning+ansiReset)
	}
	return append(lines, "", agentHintLine(hints...))
}

func item(focus agentPickerItem, kind string, row, index int) bool {
	return focus == agentPickerItem{kind: kind, row: row, index: index}
}

// agentFocused marks the line under the cursor for scrolling to keep in view.
func agentFocused(line string, focused bool) string {
	if focused {
		return line + agentFocusMark
	}
	return line
}

// agentPickerCircle is a model's or level's circle: green when it is chosen
// as recommended, orange when chosen otherwise (a recommended model whose
// levels were changed included).
func agentPickerCircle(checked, recommended, changed bool) string {
	switch {
	case !checked && recommended:
		return ansiGreen + "○" + ansiReset
	case !checked:
		return ansiGray + "○" + ansiReset
	case recommended && !changed:
		return ansiGreen + "◉" + ansiReset
	}
	return ansiCoral + "◉" + ansiReset
}
