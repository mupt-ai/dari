// Package transcripts reads the sessions coding agents keep on this computer
// and turns every agent's into the same events: messages, tool calls and
// results, reasoning, compaction, token usage, and status.
//
// It reads Claude Code, Codex, Antigravity, OpenCode, and Pi. It only reads:
// it has no account, network, or storage of its own.
//
//	file := transcripts.File{Harness: transcripts.Claude, Path: path}
//	r, err := transcripts.Open(file, transcripts.Options{})
//	page, err := r.Tail(100)          // the latest events
//	for event, err := range r.Follow(ctx) { ... } // then new ones as they happen
//
// Every event has a Seq that grows through its thread and is the same on every
// read. Save the last one, or a [Position], to go on from it later.
//
// Claude Code, Codex, and Pi write a line per record. Antigravity and OpenCode
// use SQLite, which this package reads through the function in
// [Options.SQLite], so it brings no database driver to programs that import it.
package transcripts
