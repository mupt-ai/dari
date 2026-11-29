package cli

import (
	"os"

	"github.com/spf13/cobra"

	"github.com/mupt-ai/dari/internal/auth"
	"github.com/mupt-ai/dari/internal/state"
)

func init() {
	commandRegistrars = append(commandRegistrars, func(root *cobra.Command, gf *globalFlags) {
		auth := &cobra.Command{
			Use:     "auth",
			Short:   "Manage browser sign-in for hosted Dari",
			GroupID: hostedGroup,
		}
		auth.AddCommand(
			newAuthLoginCmd(gf),
			newAuthLogoutCmd(gf),
			newAuthStatusCmd(gf),
			newAuthAddEmailCmd(gf),
			newAuthAddPhoneCmd(gf),
		)
		root.AddCommand(auth)
	})
}

func newAuthLoginCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "login",
		Short: "Open the browser and log in with Supabase auth.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			apiURL, err := gf.resolveAPIURL()
			if err != nil {
				return err
			}
			s, err := loginWithBrowser(cmd.Context(), apiURL, cmd.InOrStdin(), cmd.ErrOrStderr(), "Sign in to the Dari CLI")
			if err != nil {
				return err
			}
			// The login page already reported the account on a terminal; a
			// piped stdout still gets the machine-readable summary.
			if agentInputIsTerminal(os.Stdout) {
				return nil
			}
			return printJSON(authLoginOutput(s))
		},
	}
}

func newAuthLogoutCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "logout",
		Short: "Clear local browser login state.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			apiURL, err := gf.resolveAPIURL()
			if err != nil {
				return err
			}
			if err := auth.Logout(cmd.Context(), apiURL); err != nil {
				return err
			}
			return printJSON(map[string]any{"logged_out": true})
		},
	}
}

func newAuthStatusCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show the current browser login and org selection.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			apiURL, err := gf.resolveAPIURL()
			if err != nil {
				return err
			}
			status, err := auth.CurrentStatus(apiURL)
			if err != nil {
				return err
			}
			return printJSON(authStatusOutput(status))
		},
	}
}

func newAuthAddEmailCmd(gf *globalFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "add-email EMAIL",
		Short: "Add an email to your account; it is added once you open the confirmation link.",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			apiURL, err := gf.resolveAPIURL()
			if err != nil {
				return err
			}
			if err := auth.AddEmail(cmd.Context(), apiURL, args[0]); err != nil {
				return err
			}
			return printJSON(map[string]any{"email": args[0], "confirmation_sent": true})
		},
	}
}

func newAuthAddPhoneCmd(gf *globalFlags) *cobra.Command {
	var code string
	cmd := &cobra.Command{
		Use:   "add-phone PHONE",
		Short: "Add a phone number (E.164, like +15551234567); run again with --code to verify it.",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			apiURL, err := gf.resolveAPIURL()
			if err != nil {
				return err
			}
			phone := args[0]
			if code == "" {
				if err := auth.AddPhone(cmd.Context(), apiURL, phone); err != nil {
					return err
				}
				return printJSON(map[string]any{"phone": phone, "code_sent": true})
			}
			if _, err := auth.VerifyPhone(cmd.Context(), apiURL, phone, code); err != nil {
				return err
			}
			return printJSON(map[string]any{"phone": phone, "verified": true})
		},
	}
	cmd.Flags().StringVar(&code, "code", "", "The code texted to PHONE")
	return cmd
}

// authLoginOutput shapes the JSON response for `dari auth login` to match the
// Python CLI: {api_url, email, current_org}.
func authLoginOutput(s *state.CliState) map[string]any {
	out := map[string]any{
		"api_url":     nilIfEmpty(s.APIURL),
		"email":       nil,
		"current_org": nil,
	}
	if s.SupabaseSession != nil {
		out["email"] = s.SupabaseSession.Email
	}
	if org := s.CurrentOrg(); org != nil {
		out["current_org"] = orgToMap(*org)
	}
	return out
}

// authStatusOutput shapes the JSON response for `dari auth status`:
// {api_url, email, current_org, logged_in, session_mode}.
func authStatusOutput(s auth.Status) map[string]any {
	out := map[string]any{
		"api_url":      nilIfEmpty(s.APIURL),
		"email":        nilIfEmpty(s.Email),
		"phone":        nilIfEmpty(s.Phone),
		"current_org":  nil,
		"logged_in":    s.LoggedIn,
		"session_mode": nilIfEmpty(s.SessionMode),
	}
	if s.CurrentOrg != nil {
		out["current_org"] = orgToMap(*s.CurrentOrg)
	}
	return out
}

func orgToMap(o state.Organization) map[string]any {
	return map[string]any{
		"id":      o.ID,
		"name":    o.Name,
		"slug":    o.Slug,
		"role":    o.Role,
		"api_key": nilIfEmpty(o.APIKey),
	}
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
