package cli

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
	"github.com/mupt-ai/dari/internal/gateway"
)

// gatewayInfo is `dari gateway info`: how another program of the user's on
// this computer, such as Dari Link's `dlink`, reaches this computer's gateway
// and serves its plans (`/v1/device/plans`). It holds the gateway's key.
type gatewayInfo struct {
	URL string `json:"url"`
	Key string `json:"key"`
	ID  string `json:"id"`
	// Name is what this computer is called to its user.
	Name string `json:"name"`
	// Hosted is the signed-in account's Dari routing service and key.
	Hosted *gatewayInfoHosted `json:"hosted,omitempty"`
}

type gatewayInfoHosted struct {
	URL string `json:"url"`
	Key string `json:"key"`
}

func newGatewayInfoCmd() *cobra.Command {
	return &cobra.Command{
		Use:    "info",
		Short:  "Start this computer's gateway and print how to reach it, with its key, as JSON",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if selfHosted, err := selfHostedGateway(); err != nil {
				return err
			} else if selfHosted {
				return errors.New("DARI_GATEWAY_URL points agents at a gateway that runs elsewhere, so this computer has none")
			}
			// Nobody is asked anything: the caller is a program.
			gw, err := computerGateway(cmd.Context(), nil, cmd.ErrOrStderr())
			if err != nil {
				return err
			}
			if err := gateway.EnsureIdentity(&gw.settings); err != nil {
				return err
			}
			info := gatewayInfo{URL: gw.url, Key: gw.key, ID: gw.settings.GatewayID, Name: gateway.ComputerName()}
			if hosted := gw.settings.Hosted; hosted != nil {
				info.Hosted = &gatewayInfoHosted{URL: hosted.URL, Key: hosted.Key}
			}
			return json.NewEncoder(cmd.OutOrStdout()).Encode(info)
		},
	}
}

// computerStatus is `dari gateway status --json`, which the desktop apps read.
type computerStatus struct {
	// Gateway is "running" or "stopped".
	Gateway   string         `json:"gateway"`
	SignedIn  bool           `json:"signed_in"`
	UserEmail string         `json:"user_email,omitempty"`
	Device    computerDevice `json:"device"`
	// Plans are the plans on this computer with their quotas, as the
	// gateway's GET /v1/device/status lists them; none while it is stopped.
	Plans json.RawMessage `json:"plans"`
	// Limits are the usage rows to show for each plan, by its id.
	Limits map[string][]limitRow `json:"local_limits,omitempty"`
}

type computerDevice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func readComputerStatus(ctx context.Context) (computerStatus, error) {
	settings, _, err := gateway.Load()
	if err != nil {
		return computerStatus{}, err
	}
	status := computerStatus{
		Gateway: "stopped",
		Device:  computerDevice{ID: settings.GatewayID, Name: gateway.ComputerName()},
		Plans:   json.RawMessage("[]"),
	}
	status.SignedIn, status.UserEmail = cliSignIn()
	if !gateway.Healthy(ctx) {
		return status, nil
	}
	status.Gateway = "running"
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var device struct {
		Plans json.RawMessage `json:"plans"`
	}
	if err := api.New(gateway.LocalURL()).WithBearer(settings.LocalKey).Do(ctx, http.MethodGet, "/v1/device/status", nil, &device); err != nil {
		// An older gateway, still finishing its replies, may not answer this.
		return status, nil
	}
	if len(device.Plans) > 0 && string(device.Plans) != "null" {
		status.Plans = device.Plans
		status.Limits = desktopLimits(device.Plans, time.Now())
	}
	return status, nil
}

// Polling local status reads only the gateway cache. A refresh from either
// desktop or `accounts limits` updates that same cache for both.
func desktopLimits(raw json.RawMessage, now time.Time) map[string][]limitRow {
	var plans []struct {
		ID             string                    `json:"id"`
		Provider       string                    `json:"provider"`
		SignIn         string                    `json:"sign_in"`
		NeedsReconnect bool                      `json:"needs_reconnect"`
		Usage          []subscriptionUsageWindow `json:"usage"`
		ObservedAt     *string                   `json:"usage_observed_at"`
		Until          *string                   `json:"unavailable_until"`
		Holds          []subscriptionModelHold   `json:"model_holds"`
	}
	if json.Unmarshal(raw, &plans) != nil {
		return nil
	}
	result := make(map[string][]limitRow)
	for _, p := range plans {
		if p.Provider == "local" || p.ID == "" {
			continue
		}
		plan := subscriptionCredential{NeedsReconnect: p.NeedsReconnect, OAuthProvider: p.Provider, SafeMetadata: map[string]string{"sign_in": p.SignIn},
			Usage: &subscriptionUsage{Windows: p.Usage, ObservedAt: p.ObservedAt}, UnavailableUntil: p.Until, ModelHolds: p.Holds}
		result[p.ID] = limitsFor(plan, now).displayRows(now)
	}
	return result
}
