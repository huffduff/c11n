package main

import (
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/pocketbase/pocketbase/core"
	"github.com/spf13/cobra"

	"github.com/huffduff/c11n/internal/config"
	"github.com/huffduff/c11n/internal/hooks"
	"github.com/huffduff/c11n/internal/migrations"
)

// newInviteCommand is `c11n invite <email>`: mint a single-use sign-in link
// from inside the container, with no HTTP call and no superuser account:
//
//	kubectl exec statefulset/c11n -c c11n -- c11n invite you@example.com
//
// The database is the default data directory (C11N_DATA_DIR in the image),
// the same one serve opened.
// It writes to the same SQLite database as the running server (WAL mode makes
// that safe, as for `c11n superuser`). The link goes to stdout ALONE, so
// `LINK=$(kubectl exec ...)` works; the human-readable summary goes to stderr.
// Neither ends up in the pod log: an exec session's output is not container
// output.
func newInviteCommand(app core.App, h *hooks.Hooks) *cobra.Command {
	var role, name, httpAddr string
	command := &cobra.Command{
		Use:   "invite <email>",
		Short: "Mint a single-use sign-in link for a reviewer (prints the link)",
		Long: "Creates the user if needed and prints a single-use sign-in link.\n\n" +
			"Without --role an existing user keeps their role (a fresh link for\n" +
			"someone who lost theirs) and a new user becomes a client. --name names\n" +
			"a new user (default: from the email; they can change it on first\n" +
			"sign-in); an existing user keeps their name. Older unused\n" +
			"links for the same user stop working. Run it where the server runs;\n" +
			"it uses the same default data directory (C11N_DATA_DIR) unless --dir\n" +
			"is given. The link's origin is C11N_PUBLIC_URL, or derived from --http\n" +
			"exactly as `serve` derives it.",
		Example:      "  c11n invite ann@example.com --role team --name \"Ann Lee\"",
		SilenceUsage: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) != 1 {
				return errors.New("expected exactly one argument: the email to invite")
			}
			adminAddr := os.Getenv("C11N_ADMIN_ADDR")
			if adminAddr == "" {
				adminAddr = config.DefaultAdminAddr
			}
			publicURL, err := config.ResolvePublicURL(os.Getenv("C11N_PUBLIC_URL"), httpAddr, adminAddr)
			if err != nil {
				return err
			}
			inv, err := h.InviteFromCLI(app, publicURL, args[0], name, role)
			if err != nil {
				return err
			}
			summary := fmt.Sprintf("invite for %s (%s) as %s (single use, expires %s)", inv.Email, inv.Name, inv.Role, inv.ExpiresAt)
			if inv.PreviousRole != "" && inv.PreviousRole != inv.Role {
				summary += fmt.Sprintf("; role changed from %s", inv.PreviousRole)
			}
			fmt.Fprintln(os.Stderr, summary)
			fmt.Fprintln(os.Stdout, inv.Link)
			return nil
		},
	}
	command.Flags().StringVar(&role, "role", "", "one of "+strings.Join(migrations.Roles, "/")+" (default: keep the existing role, client for a new user)")
	command.Flags().StringVar(&name, "name", "", "display name for a new user (default: derived from the email)")
	command.Flags().StringVar(&httpAddr, "http", config.DefaultPublicAddr, "the server's --http, to derive the link's origin when C11N_PUBLIC_URL is unset")
	return command
}
