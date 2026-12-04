package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// tracesSearchDefaultSince is how far back a search looks without --since.
const tracesSearchDefaultSince = 30 * 24 * time.Hour

type tracesSearchPage struct {
	Conversations []struct {
		ConversationRef string    `json:"conversation_ref"`
		Title           *string   `json:"title"`
		LastAt          time.Time `json:"last_at"`
		ModelSteps      int       `json:"model_steps"`
		SearchMatch     *struct {
			Excerpt string `json:"excerpt"`
		} `json:"search_match"`
	} `json:"conversations"`
	ConversationCount int `json:"conversation_count"`
}

func newTracesSearchCmd(gf *globalFlags) *cobra.Command {
	var since, organizationID string
	var limit int
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "search <text>",
		Short: "Find agent sessions by what was said in them",
		Long: "Find the agent sessions whose prompts or replies contain the text, ignoring case, newest first. Titles and IDs match too. " +
			"A session's last reply is not searchable, and requests made in private mode are never stored. Open a session with `dari traces get <ref>`.",
		Example: "  dari traces search \"stripe webhook\"\n  dari traces search flaky test --since 2026-11-01",
		Args:    cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			term := strings.TrimSpace(strings.Join(args, " "))
			if term == "" {
				return fmt.Errorf("search text is empty")
			}
			if len(term) > 200 {
				return fmt.Errorf("search text is longer than 200 characters")
			}
			if limit < 1 || limit > activityMaxPage {
				return fmt.Errorf("--limit must be between 1 and %d", activityMaxPage)
			}
			to := time.Now().Add(time.Minute)
			from, err := parseImportSince(since)
			if err != nil {
				return err
			}
			if from.IsZero() {
				from = to.Add(-tracesSearchDefaultSince)
			}
			if to.Sub(from) > 366*24*time.Hour {
				return fmt.Errorf("--since can reach back at most 366 days")
			}
			query := url.Values{
				"from":           {from.UTC().Format(time.RFC3339Nano)},
				"to":             {to.UTC().Format(time.RFC3339Nano)},
				"search":         {term},
				"sort_by":        {"last_active"},
				"sort_direction": {"desc"},
				"limit":          {strconv.Itoa(limit)},
			}
			var body json.RawMessage
			if err := fetchActivity(cmd, gf, organizationID, "conversations", query, &body); err != nil {
				return err
			}
			if asJSON {
				var decoded any
				if err := json.Unmarshal(body, &decoded); err != nil {
					return err
				}
				return printJSON(decoded)
			}
			var page tracesSearchPage
			if err := json.Unmarshal(body, &page); err != nil {
				return fmt.Errorf("decode search results: %w", err)
			}
			printTracesSearch(cmd.OutOrStdout(), term, from, page)
			return nil
		},
	}
	f := cmd.Flags()
	f.StringVar(&since, "since", "", "Search sessions active on or after this date (YYYY-MM-DD or RFC3339; default: the last 30 days)")
	f.IntVar(&limit, "limit", 20, "Maximum sessions to show (at most 100)")
	f.BoolVar(&asJSON, "json", false, "Print the API response as JSON")
	f.StringVar(&organizationID, "organization-id", "", "Search an explicit organization using browser login")
	return cmd
}

func printTracesSearch(out io.Writer, term string, from time.Time, page tracesSearchPage) {
	if len(page.Conversations) == 0 {
		fmt.Fprintf(out, "No sessions since %s mention %q.\n", from.Local().Format(time.DateOnly), term)
		return
	}
	for i, session := range page.Conversations {
		if i > 0 {
			fmt.Fprintln(out)
		}
		title := "Untitled"
		if session.Title != nil && *session.Title != "" {
			title = *session.Title
		}
		steps := "steps"
		if session.ModelSteps == 1 {
			steps = "step"
		}
		fmt.Fprintf(out, "%s  %s  (%d %s)\n", session.LastAt.Local().Format("2006-01-02 15:04"), title, session.ModelSteps, steps)
		if session.SearchMatch != nil {
			fmt.Fprintf(out, "  %s\n", session.SearchMatch.Excerpt)
		}
		fmt.Fprintf(out, "  dari traces get %s\n", session.ConversationRef)
	}
	if page.ConversationCount > len(page.Conversations) {
		more := "use --limit for more"
		if len(page.Conversations) >= activityMaxPage {
			more = "narrow it with --since"
		}
		fmt.Fprintf(out, "\nShowing %d of %d sessions; %s.\n", len(page.Conversations), page.ConversationCount, more)
	}
}
