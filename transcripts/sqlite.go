package transcripts

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"strings"
)

// SQLite runs a query on a database file, read-only, and returns its rows. The
// queries this package makes have one text column, and use SQLite's JSON
// functions.
type SQLite func(path, query string) ([]string, error)

// SQLiteCommand runs the sqlite3 command, which macOS has and other systems may
// need installed. It starts a process for each query.
func SQLiteCommand(path, query string) ([]string, error) {
	command, err := exec.LookPath("sqlite3")
	if err != nil {
		return nil, errors.New("reading this transcript needs the sqlite3 command")
	}
	output, err := exec.Command(command, "-readonly", "-list", "-noheader", "-cmd", ".timeout 2000", readOnly(path), query).Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			err = errors.New(strings.TrimSpace(string(exit.Stderr)))
		}
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if len(output) == 0 {
		return nil, nil
	}
	return strings.Split(strings.TrimSuffix(string(output), "\n"), "\n"), nil
}

// SQLiteDriver uses the database/sql driver the program registered under this
// name, such as "sqlite" for modernc.org/sqlite.
func SQLiteDriver(name string) SQLite {
	return func(path, query string) ([]string, error) {
		db, err := sql.Open(name, readOnly(path)+"&_pragma=busy_timeout(2000)")
		if err != nil {
			return nil, err
		}
		defer db.Close()
		rows, err := db.Query(query)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", path, err)
		}
		defer rows.Close()
		var result []string
		for rows.Next() {
			var text string
			if err := rows.Scan(&text); err != nil {
				return nil, fmt.Errorf("read %s: %w", path, err)
			}
			result = append(result, text)
		}
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("read %s: %w", path, err)
		}
		return result, nil
	}
}

// readOnly is a database's address, opened without writing beside it. While an
// agent has the database open its newest rows are in a -wal file. With none,
// opening it as usual would make one and leave it there.
func readOnly(path string) string {
	address := "file:" + (&url.URL{Path: path}).EscapedPath() + "?mode=ro"
	if _, err := os.Stat(path + "-wal"); errors.Is(err, fs.ErrNotExist) {
		address += "&immutable=1"
	}
	return address
}

// rowSpan is how far apart a table's rows are in Seq, which leaves room for
// each row's events.
const rowSpan = 10_000

// rowBatch is how many of a table's rows one query reads.
const rowBatch = 200

// sqlText is a string as an SQL literal.
func sqlText(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }
