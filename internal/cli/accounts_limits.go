package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

func newAccountsLimitsCmd() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "limits",
		Short: "Show quota left and reset times for every plan on this computer",
		Long: `Refresh usage through this computer's gateway, ignoring DARI_GATEWAY_URL.
The gateway asks supported providers and keeps the last reading on failure.
Pace compares usage with the fraction of a fixed window elapsed at the reading.
A positive pace_delta_pp means more percentage points used than at even pace.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			plans, err := localLimitPlans(cmd.Context(), cmd.ErrOrStderr())
			if err != nil {
				return err
			}
			now := time.Now()
			rows := make([]planLimits, 0, len(plans))
			for _, plan := range plans {
				rows = append(rows, limitsFor(plan, now))
			}
			out := cmd.OutOrStdout()
			if asJSON {
				return json.NewEncoder(out).Encode(map[string]any{"subscriptions": rows})
			}
			if len(rows) == 0 {
				fmt.Fprintln(out, "No plans connected on this computer.")
			}
			for i, row := range rows {
				if i > 0 {
					fmt.Fprintln(out)
				}
				row.print(out, now)
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print the limits as JSON")
	return cmd
}

// Read the running companion directly, without resolving hosted routing access.
// Only a stopped companion with a database needs the usual startup path.
func localLimitPlans(ctx context.Context, stderr io.Writer) ([]subscriptionCredential, error) {
	settings, ok, err := gateway.Load()
	if err != nil || !ok || settings.LocalKey == "" {
		return nil, err
	}
	client := api.New(gateway.LocalURL()).WithBearer(settings.LocalKey)
	if !gateway.Healthy(ctx) {
		if !gateway.HasDatabase() {
			return nil, nil
		}
		client, err = computerClient(ctx, nil, stderr)
		if err != nil {
			return nil, err
		}
	}
	client.HTTP.CheckRedirect = func(*http.Request, []*http.Request) error {
		return fmt.Errorf("unexpected redirect from local gateway")
	}
	return subscriptionsAt(ctx, client, "/v1/organizations/current/credentials?refresh_usage=true&reported_only=true")
}

type planLimits struct {
	chatGPTSignIn bool
	Name          string        `json:"name"`
	Provider      string        `json:"provider"`
	Label         *string       `json:"label,omitempty"`
	Status        string        `json:"status"`
	Windows       []limitWindow `json:"windows"`
	Holds         []limitHold   `json:"holds"`
}

type limitWindow struct {
	subscriptionUsageWindow
	Freshness    string  `json:"freshness"`
	PercentLeft  float64 `json:"percent_left"`
	ResetSeconds int64   `json:"reset_in_seconds"`
	evenLeft     *float64
	Pace         *float64 `json:"pace_delta_pp"`
}

type limitHold struct {
	Model string    `json:"model,omitempty"`
	Until time.Time `json:"until"`
}

// Older device-status windows predate the gateway's display labels. Match
// usageWindowLabel in subscriptions/http.ts until the gateway is updated.
func legacyWindowLabel(w subscriptionUsageWindow) string {
	var label string
	switch m := w.Minutes; {
	case m == 7*24*60:
		label = "Weekly"
	case m == 30*24*60:
		label = "Monthly"
	case m%(24*60) == 0:
		label = fmt.Sprintf("%d Day", m/(24*60))
	case m%60 == 0:
		label = fmt.Sprintf("%d Hour", m/60)
	default:
		label = fmt.Sprintf("%d Minute", m)
	}
	switch w.ModelFamily {
	case "":
		return label
	case "fable":
		return "Claude Fable " + label
	default:
		return w.ModelFamily + " " + label
	}
}

func limitsFor(plan subscriptionCredential, now time.Time) planLimits {
	row := planLimits{
		chatGPTSignIn: plan.OAuthProvider == codexSubscription.id && plan.SafeMetadata["sign_in"] == "chatgpt",
		Name:          plan.Name, Provider: subscriptionAlias(plan.OAuthProvider), Label: plan.Label,
		Status:  subscriptionStatus(plan),
		Windows: []limitWindow{}, Holds: []limitHold{},
	}
	// A rejected sign-in also has a retry deadline. It isn't a quota reset.
	if plan.NeedsReconnect {
		row.Status = "needs_reconnect"
	} else if plan.UnavailableUntil != nil {
		if until, err := time.Parse(time.RFC3339Nano, *plan.UnavailableUntil); err == nil && until.After(now) {
			row.Holds = append(row.Holds, limitHold{Until: until})
		}
	}
	for _, h := range activeModelHolds(plan, now) {
		until, _ := time.Parse(time.RFC3339Nano, h.UnavailableUntil)
		row.Holds = append(row.Holds, limitHold{Model: h.Model, Until: until})
	}
	if plan.Usage == nil {
		return row
	}
	for _, w := range plan.Usage.Windows {
		reset, err := time.Parse(time.RFC3339Nano, w.ResetsAt)
		if err != nil || !reset.After(now) {
			continue
		}
		if w.Label == "" {
			w.Label = legacyWindowLabel(w)
		}
		observed := plan.usageObservedAt()
		// Older gateways ignore reported_only. They synthesize a full window
		// at the plan hold, and cannot date a retained family meter independently.
		if w.ObservedAt == "" && w.ModelFamily == "" && w.Utilization == 1 && plan.UnavailableUntil != nil && *plan.UnavailableUntil == w.ResetsAt {
			continue
		}
		if w.ObservedAt != "" || w.ModelFamily != "" {
			observed, _ = time.Parse(time.RFC3339Nano, w.ObservedAt)
		} else if !observed.IsZero() {
			w.ObservedAt = observed.Format(time.RFC3339Nano)
		}
		window := limitWindow{
			Freshness:               "fresh",
			subscriptionUsageWindow: w,
			PercentLeft:             math.Round(1000*(1-min(1, max(0, w.Utilization)))) / 10,
			ResetSeconds:            int64(math.Ceil(reset.Sub(now).Seconds())),
		}
		switch {
		case observed.IsZero() || observed.After(now):
			window.Freshness = "unknown"
		case now.Sub(observed) >= usageStaleAfter:
			window.Freshness = "stale"
		}
		// Monthly credit renewals aren't fixed-length windows. Never extrapolate
		// from an old reading, or one taken before the reported window began.
		fixed := w.Minutes == 5*60 || w.Minutes == 7*24*60
		if fixed && window.Freshness == "fresh" && (plan.OAuthProvider == claudeSubscription.id || plan.codexSignIn()) {
			elapsed := 1 - reset.Sub(observed).Minutes()/float64(w.Minutes)
			if elapsed >= 0 {
				delta := math.Round((w.Utilization - elapsed) * 100)
				window.Pace = &delta
				left := (1 - elapsed) * 100
				window.evenLeft = &left
			}
		}
		row.Windows = append(row.Windows, window)
	}
	return row
}

func (r planLimits) print(out io.Writer, now time.Time) {
	fmt.Fprintf(out, "%s · %s", r.Provider, r.Name)
	if r.Label != nil && *r.Label != "" {
		fmt.Fprintf(out, " · %s", *r.Label)
	}
	fmt.Fprintf(out, " · %s\n", r.Status)
	for _, row := range r.displayRows(now) {
		if row.PercentLeft == nil {
			fmt.Fprintln(out, "  "+row.Detail)
			continue
		}
		reset := row.Reset
		if row.Detail != "" {
			reset = fmt.Sprintf("%-7s · %s", reset, row.Detail)
		}
		fmt.Fprintf(out, "  %-20s %5g%% left · resets in %s\n", row.Label, *row.PercentLeft, reset)
	}
}

// Only local desktop status and the terminal use these rows. A nil percentage
// is a note (hold or missing reading), distinct from an empty quota.
type limitRow struct {
	Label       string   `json:"label,omitempty"`
	PercentLeft *float64 `json:"percent_left,omitempty"`
	EvenLeft    *float64 `json:"even_left,omitempty"`
	Reset       string   `json:"reset,omitempty"`
	Detail      string   `json:"detail,omitempty"`
	Freshness   string   `json:"freshness,omitempty"`
}

func (r planLimits) displayRows(now time.Time) []limitRow {
	rows := []limitRow{}
	// Sign in with ChatGPT has no quota endpoint. Missing windows are expected.
	if len(r.Windows) == 0 && !r.chatGPTSignIn {
		rows = append(rows, limitRow{Detail: "Usage unavailable"})
	}
	for _, w := range r.Windows {
		row := limitRow{Label: w.Label, PercentLeft: &w.PercentLeft, Reset: limitDuration(time.Duration(w.ResetSeconds) * time.Second), Freshness: w.Freshness, EvenLeft: w.evenLeft}
		switch {
		case w.Freshness == "unknown":
			row.Detail = "reading time unknown"
		case w.Freshness == "stale":
			observed, _ := time.Parse(time.RFC3339Nano, w.ObservedAt)
			row.Detail = fmt.Sprintf("stale (%s ago)", limitDuration(now.Sub(observed)))
		case w.Pace == nil:
		case *w.Pace == 0:
			row.Detail = "on pace"
		case *w.Pace > 0:
			row.Detail = fmt.Sprintf("%.0f pp over even usage", *w.Pace)
		default:
			row.Detail = fmt.Sprintf("%.0f pp under even usage", -*w.Pace)
		}
		rows = append(rows, row)
	}
	for _, h := range r.Holds {
		scope := "Plan"
		if h.Model != "" {
			scope = h.Model
		}
		rows = append(rows, limitRow{Detail: fmt.Sprintf("%s held for %s", scope, limitDuration(h.Until.Sub(now)))})
	}
	return rows
}

func limitDuration(d time.Duration) string {
	minutes := int(d.Minutes())
	switch {
	case minutes >= 1440:
		return fmt.Sprintf("%dd %dh", minutes/1440, minutes/60%24)
	case minutes >= 60:
		return fmt.Sprintf("%dh %dm", minutes/60, minutes%60)
	case minutes > 0:
		return fmt.Sprintf("%dm", minutes)
	default:
		return "<1m"
	}
}
