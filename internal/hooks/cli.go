package hooks

import (
	"errors"
	"fmt"
	"strings"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"

	"github.com/huffduff/c11n/internal/migrations"
)

// CLIInvite is what `c11n invite` reports.
type CLIInvite struct {
	Email string
	// Name is the user's display name after the invite: the one given for a
	// new user, the derived default, or an existing user's own.
	Name      string
	Role      string
	Link      string
	ExpiresAt string
	// PreviousRole is the existing user's role before this invite, "" for a
	// new user.
	PreviousRole string
}

// InviteFromCLI mints a copy-link invite as the operator. The command runs
// inside the container (kubectl exec) against the server's data directory, so
// whoever can run it already holds the database: the same trust as
// `c11n superuser`. Like a superuser it bypasses ADR 0008's inviter table, and
// it goes through the invite route's write path (re-enable, close older
// links, mint).
//
// An empty role keeps an existing user's role (a fresh link for someone who
// lost theirs, owners included) and makes a new user a client, the least
// privileged role. name names a NEW user ("" derives it from the email); an
// existing user keeps theirs, as with the route.
//
// publicURL is the review site's origin (config.ResolvePublicURL): there is no
// request to take a Host from, and a link without an origin is not clickable.
func (h *Hooks) InviteFromCLI(app core.App, publicURL, email, name, role string) (*CLIInvite, error) {
	if publicURL == "" {
		return nil, errors.New("cannot tell the review site's URL: set C11N_PUBLIC_URL, or pass the server's loopback --http")
	}
	email = strings.ToLower(strings.TrimSpace(email))
	if email == "" || strings.Index(email, "@") <= 0 {
		return nil, fmt.Errorf("%q is not a valid email", email)
	}
	if role != "" && !contains(migrations.Roles, role) {
		return nil, fmt.Errorf("--role must be one of %s", strings.Join(migrations.Roles, "/"))
	}
	name = normalizeName(name)
	if name != "" {
		if problem := validName(name); problem != "" {
			return nil, fmt.Errorf("--name: %s", problem)
		}
	}
	// A wrong data directory opens (and creates) a database with PocketBase's
	// system collections but none of c11n's: say so instead of a bare "no rows".
	if _, err := app.FindCollectionByNameOrId("invites"); err != nil {
		return nil, fmt.Errorf("no c11n schema in %s: is that the server's data directory? (set C11N_DATA_DIR or --dir as serve has it)", app.DataDir())
	}

	target, err := app.FindFirstRecordByFilter("users", "email = {:email}", dbx.Params{"email": email})
	if err != nil {
		target = nil
	}
	previous := ""
	if target != nil {
		previous = target.GetString("role")
	}
	if role == "" {
		role = previous
	}
	if role == "" {
		role = "client"
	}
	user, token, invite, err := h.issueInvite(app, email, name, role, target, "")
	if err != nil {
		return nil, err
	}
	// The audit line, without the secret (see bootstrapOwner).
	app.Logger().Info("c11n invite: minted from the CLI", "email", email, "role", role, "invite", invite.Id)
	return &CLIInvite{
		Email:        email,
		Name:         user.GetString("name"),
		Role:         role,
		Link:         publicURL + "/__c11n/auth/#t=" + token,
		ExpiresAt:    invite.GetDateTime("expiresAt").Time().UTC().Format(isoLayout),
		PreviousRole: previous,
	}, nil
}
