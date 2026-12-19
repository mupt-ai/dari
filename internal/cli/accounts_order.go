package cli

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/api"
)

// planKinds are the names `dari accounts order` takes for a kind of plan,
// beside each provider's ID and its `dari accounts subscription` name.
var planKinds = map[string]string{
	"claude":  claudeSubscription.id,
	"chatgpt": codexSubscription.id,
}

// planKind is the provider ID a plan kind names, or "" when it names none.
func planKind(arg string) string {
	arg = strings.ToLower(strings.TrimSpace(arg))
	if id, ok := planKinds[arg]; ok {
		return id
	}
	if provider, ok := subscriptionProviders[arg]; ok {
		return provider.id
	}
	for _, provider := range allSubscriptionProviders {
		if provider.id == arg {
			return provider.id
		}
	}
	return ""
}

// newAccountsOrderCmd sets the order one kind of plan serves in, on this
// computer. Routers never name plans; this is the only place their order lives.
func newAccountsOrderCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "order <claude|chatgpt|grok|muse-code|opencode-go|vercel-token-pass> <PLAN_NAME>...",
		Short: "Set the order this computer's plans of one kind serve in",
		Long: "Sets the order this computer's plans of one kind serve in: the first plan that is not held serves, and\n" +
			"a reset step in a router spends a banked reset on the first plan of its kind. Name every plan of that kind,\n" +
			"as `dari accounts subscription list` shows them. The order stays on this computer; Dari never holds it.",
		Example: "  dari accounts order claude CLAUDE-2 CLAUDE-1",
		Args:    cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			provider := planKind(args[0])
			if provider == "" {
				return fmt.Errorf("unknown kind of plan %q: expected claude, chatgpt, grok, muse-code, opencode-go, or vercel-token-pass", args[0])
			}
			names := make([]string, len(args)-1)
			for i, name := range args[1:] {
				names[i] = strings.ToUpper(strings.TrimSpace(name))
			}
			client, err := planClient(cmd.Context(), nil, cmd.ErrOrStderr())
			if err != nil {
				return err
			}
			var resp map[string]any
			body := map[string]any{"provider": provider, "names": names}
			if err := client.Do(cmd.Context(), http.MethodPut, "/v1/organizations/current/credentials/plan-order", body, &resp); err != nil {
				return api.HumanError(err)
			}
			return printJSON(resp)
		},
	}
}
