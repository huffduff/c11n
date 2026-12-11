// Package migrations is c11n's database schema as Go code.
//
// Importing it (for side effects) registers one migration with PocketBase's
// core.AppMigrations; the binary applies it on `serve` and on any command that
// boots the app. The project is greenfield, so the schema is written in its
// final state rather than as a history of steps.
//
// Design notes that used to live in 17 separate JS migrations:
//
//   - Rules answer "may this caller touch this collection at all". Per-field
//     guarantees (author/project/seq immutable, the 4 KB anchorMeta cap,
//     server-owned editedAt) live in internal/hooks. The rules keep their own
//     field blocklists as a floor: `@request.body.X:isset = false` refuses a
//     body that mentions X at all.
//   - `@request.auth.disabled != true` is appended to every rule of comments,
//     replies and projects, so a revoked account loses the data plane even
//     with a token minted before the revoke. The original rule is wrapped in
//     parentheses first: `a || b` must become `(a || b) && gate`, not
//     `a || b && gate`, because `&&` binds tighter than `||`.
//   - A relation field has no `unique` flag, so ON CONFLICT targets (the
//     comment counters, the error write budget) come from explicit unique
//     indexes.
package migrations

import (
	"errors"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/types"
)

// File is the migration's registered name (PocketBase tracks applied
// migrations by it).
const File = "1_c11n_schema.go"

// Roles are the values of users.role and invites.role (ADR 0008).
var Roles = []string{"owner", "team", "client", "agent"}

func init() {
	core.AppMigrations.Register(up, nil, File)
}

const (
	authed     = `@request.auth.id != ""`
	hasRole    = `@request.auth.role != ""`
	notDisable = ` && @request.auth.disabled != true`
)

// gated wraps a rule so a disabled account never passes it.
func gated(rule string) *string {
	r := "(" + rule + ")" + notDisable
	return &r
}

func rule(r string) *string { return &r }

func up(app core.App) error {
	users, err := app.FindCollectionByNameOrId("users")
	if err != nil {
		return err
	}
	if err := migrateUsers(app, users); err != nil {
		return err
	}

	projects, err := saveProjects(app)
	if err != nil {
		return err
	}
	comments, err := saveComments(app, projects, users)
	if err != nil {
		return err
	}
	if err := saveReplies(app, comments, users); err != nil {
		return err
	}
	if err := saveCommentCounters(app, projects); err != nil {
		return err
	}
	if err := saveInvites(app, users); err != nil {
		return err
	}
	if err := saveOverlayErrors(app, users); err != nil {
		return err
	}

	// One project per deployment (ADR 0005); the overlay looks up "default".
	record := core.NewRecord(projects)
	record.Set("name", "Default")
	record.Set("slug", "default")
	return app.Save(record)
}

// migrateUsers closes signup, adds the identity columns and turns passwords
// off. Users are created only by an invite (the route or `c11n invite`) or a
// superuser, and sign in with the magic link (ADR 0006). `password` stays in
// the schema because PocketBase requires it on auth records.
func migrateUsers(app core.App, users *core.Collection) error {
	// nil rule = superuser only.
	users.CreateRule = nil
	// PocketBase's default is `id = @request.auth.id`, which lets a signed-in
	// user PATCH their own role. internal/hooks refuses these by comparing the
	// stored row; this is the floor for a body that mentions them at all.
	users.UpdateRule = rule(
		"id = @request.auth.id" +
			" && @request.body.role:isset = false" +
			" && @request.body.email:isset = false" +
			" && @request.body.verified:isset = false" +
			" && @request.body.disabled:isset = false",
	)
	// Any member may view any user, so `expand: author` (lists and realtime
	// both check this rule) resolves every author's name, and the overlay can
	// show who is online. Listing stays own-row: the roster is
	// /api/c11n/members. What a view exposes is cut down by the users enrich
	// hook in internal/hooks (name, role, avatar, timestamps only).
	users.ViewRule = gated(authed + " && " + hasRole)
	users.PasswordAuth.Enabled = false

	// Every member has a display name: it is what the overlay shows on every
	// comment, reply and avatar. A create without one is given a name derived
	// from the email (internal/hooks), so Required never refuses a create; it
	// stops a later save from blanking it. 80 runes, as the hooks enforce.
	name, ok := users.Fields.GetByName("name").(*core.TextField)
	if !ok {
		return errors.New("users.name is not a text field")
	}
	name.Required = true
	name.Max = 80

	users.Fields.Add(
		&core.SelectField{Name: "role", Required: true, MaxSelect: 1, Values: Roles},
		// `disabled` is the revoked flag. The role survives a revoke, so
		// re-inviting restores the same account.
		&core.BoolField{Name: "disabled"},
		// Set once the person has chosen (or kept) their display name in the
		// overlay. Until then the overlay asks them on sign-in. Users write it
		// themselves (it is not privileged); it is hidden from other members.
		&core.BoolField{Name: "nameConfirmed"},
	)
	return app.Save(users)
}

func autodates() []core.Field {
	return []core.Field{
		&core.AutodateField{Name: "created", OnCreate: true},
		&core.AutodateField{Name: "updated", OnCreate: true, OnUpdate: true},
	}
}

func saveProjects(app core.App) (*core.Collection, error) {
	c := core.NewBaseCollection("projects")
	c.ListRule = gated(authed)
	c.ViewRule = gated(authed)
	// create/update/delete stay nil: superuser only.
	c.Fields.Add(
		&core.TextField{Name: "name", Required: true},
		&core.TextField{Name: "slug", Required: true},
		&core.URLField{Name: "upstream"},
	)
	c.Fields.Add(autodates()...)
	c.AddIndex("idx_projects_slug", true, "slug", "")
	return c, app.Save(c)
}

func saveComments(app core.App, projects, users *core.Collection) (*core.Collection, error) {
	c := core.NewBaseCollection("comments")

	// ADR 0008 matrix:
	//   view            owner team client agent (agent: API only)
	//   top-level post  owner team client       (agent denied)
	//   resolve/reopen  owner team any; author own thread; agent never
	//   delete          author, or owner
	// A role is required to read: ADR 0005 gives each site its own deployment,
	// so every account is that project's stakeholder, but a role-less token
	// reads nothing.
	read := authed + " && " + hasRole
	c.ListRule = gated(read)
	c.ViewRule = gated(read)
	c.CreateRule = gated(read + ` && @request.auth.role != "agent" && author = @request.auth.id`)
	c.UpdateRule = gated(
		read + " && (" +
			// The author may edit their own comment; an agent author may not
			// toggle `resolved`.
			`(author = @request.auth.id && (@request.auth.role != "agent" || @request.body.resolved:isset = false))` +
			// Owner/team may resolve or reopen others' threads, and nothing else.
			` || ((@request.auth.role = "owner" || @request.auth.role = "team")` +
			" && @request.body.body:isset = false" +
			" && @request.body.selector:isset = false" +
			" && @request.body.anchorMeta:isset = false" +
			" && @request.body.path:isset = false" +
			" && @request.body.author:isset = false" +
			" && @request.body.project:isset = false" +
			" && @request.body.seq:isset = false" +
			" && @request.body.editedAt:isset = false" +
			"))",
	)
	c.DeleteRule = gated(authed + ` && (author = @request.auth.id || @request.auth.role = "owner")`)

	c.Fields.Add(
		&core.RelationField{Name: "project", Required: true, CollectionId: projects.Id, MaxSelect: 1},
		&core.TextField{Name: "path", Required: true},
		&core.TextField{Name: "selector", Required: true},
		// Every comment is anchored to an element the reviewer picked, so the
		// anchor's metadata always exists; Required refuses null, {} and "".
		// Its shape is checked by a create hook (internal/hooks). 50 KB is the
		// storage ceiling. The 4 KB cap is that same hook: PocketBase validates
		// the whole record on every save, so a field-level cap would make any
		// older oversized row unrepairable.
		&core.JSONField{Name: "anchorMeta", Required: true, MaxSize: 50000},
		&core.TextField{Name: "body", Required: true},
		&core.RelationField{Name: "author", Required: true, CollectionId: users.Id, MaxSelect: 1},
		&core.BoolField{Name: "resolved"},
		// Assigned by the create hook from comment_counters.
		&core.NumberField{Name: "seq", Min: types.Pointer(1.0)},
		// Date, not autodate: autodate would fire on every update, which is
		// the `updated` problem again. The hook stamps it on a real body edit.
		&core.DateField{Name: "editedAt"},
	)
	c.Fields.Add(autodates()...)
	// The overlay lists comments per project+page on every load.
	c.AddIndex("idx_comments_project_path", false, "project, path", "")
	c.AddIndex("idx_comments_project_seq", true, "project, seq", "")
	return c, app.Save(c)
}

func saveReplies(app core.App, comments, users *core.Collection) error {
	c := core.NewBaseCollection("replies")
	read := authed + " && " + hasRole
	c.ListRule = gated(read)
	c.ViewRule = gated(read)
	c.CreateRule = gated(read + " && author = @request.auth.id")
	// Everyone, the agent included, may edit or delete only their own replies.
	c.UpdateRule = gated(authed + " && author = @request.auth.id")
	c.DeleteRule = gated(authed + " && author = @request.auth.id")
	c.Fields.Add(
		&core.RelationField{Name: "comment", Required: true, CollectionId: comments.Id, MaxSelect: 1, CascadeDelete: true},
		&core.TextField{Name: "body", Required: true},
		&core.RelationField{Name: "author", Required: true, CollectionId: users.Id, MaxSelect: 1},
		&core.DateField{Name: "editedAt"},
	)
	c.Fields.Add(autodates()...)
	return app.Save(c)
}

// saveCommentCounters holds the last seq handed out per project. The create
// hook upserts it in one statement, which takes SQLite's write lock before the
// value is read; SELECT MAX(seq)+1 took no lock and lost races to the unique
// (project, seq) index. All rules nil: only hooks and superusers touch it.
// No autodate fields: the hook writes it with raw SQL.
func saveCommentCounters(app core.App, projects *core.Collection) error {
	c := core.NewBaseCollection("comment_counters")
	c.Fields.Add(
		// Derived state: it must not outlive its project, and a required
		// relation without cascade would make the project undeletable.
		&core.RelationField{Name: "project", Required: true, CollectionId: projects.Id, MaxSelect: 1, CascadeDelete: true},
		// Not required: PocketBase treats the zero value as blank.
		&core.NumberField{Name: "next"},
	)
	c.AddIndex("idx_comment_counters_project", true, "project", "")
	return app.Save(c)
}

// saveInvites: hooks-and-superusers only. The token hash must never be
// listable, and an invite is a bearer artefact.
func saveInvites(app core.App, users *core.Collection) error {
	c := core.NewBaseCollection("invites")
	c.Fields.Add(
		// Kept apart from the relation: the invite outlives a deleted user so
		// the audit trail survives.
		&core.TextField{Name: "email", Required: true},
		&core.SelectField{Name: "role", Required: true, MaxSelect: 1, Values: Roles},
		&core.RelationField{Name: "invitedBy", CollectionId: users.Id, MaxSelect: 1},
		&core.RelationField{Name: "user", Required: true, CollectionId: users.Id, MaxSelect: 1, CascadeDelete: true},
		// sha256 hex of the magic token; a database read cannot mint a session.
		&core.TextField{Name: "tokenHash", Required: true},
		&core.DateField{Name: "expiresAt", Required: true},
		// Non-empty means the link is spent.
		&core.DateField{Name: "usedAt"},
	)
	c.Fields.Add(autodates()...)
	c.AddIndex("idx_invites_token_hash", true, "tokenHash", "")
	c.AddIndex("idx_invites_user", false, "user", "")
	return app.Save(c)
}

// saveOverlayErrors is the overlay's own error beacon. Rows are written only
// by POST /api/c11n/errors, which enforces same-origin JSON, the caller, the
// write budgets and the dedupe; a direct collection write is superuser-only.
func saveOverlayErrors(app core.App, users *core.Collection) error {
	ownerTeam := `(@request.auth.role = "owner" || @request.auth.role = "team") && @request.auth.disabled != true`

	errs := core.NewBaseCollection("overlay_errors")
	errs.ListRule = rule(authed + " && " + ownerTeam)
	errs.ViewRule = rule(authed + " && " + ownerTeam)
	errs.Fields.Add(
		// Hard caps: a broken page can produce a megabyte stack, and storing it
		// would be the failure mode, not the report.
		&core.TextField{Name: "message", Required: true, Max: 1024},
		&core.TextField{Name: "stack", Max: 4096},
		// The page PATH, not the full URL: a review link's query can carry a
		// token or a reviewer email.
		&core.TextField{Name: "url", Max: 1024},
		&core.TextField{Name: "ua", Max: 512},
		&core.TextField{Name: "version", Max: 64},
		&core.TextField{Name: "context", Max: 64},
		// sha256(message \n stack \n context).
		&core.TextField{Name: "signature", Max: 64},
		&core.NumberField{Name: "count", Required: true, Min: types.Pointer(1.0), Max: types.Pointer(2147483647.0)},
		&core.DateField{Name: "firstSeen", Required: true},
		&core.DateField{Name: "lastSeen", Required: true},
		&core.RelationField{Name: "user", CollectionId: users.Id, MaxSelect: 1, CascadeDelete: true},
	)
	errs.Fields.Add(autodates()...)
	// One row per error per user is a database fact, not a SELECT window.
	errs.AddIndex("idx_overlay_errors_signature", true, "user, signature", "")
	// The new-signature rate limit counts a user's recent rows.
	errs.AddIndex("idx_overlay_errors_user_created", false, "user, created", "")
	if err := app.Save(errs); err != nil {
		return err
	}

	// A tiny per-user-per-minute write counter, so dedupe updates count against
	// the write budget too. Plain text, not a relation: it must also work for a
	// superuser report with no user, keyed "-".
	writes := core.NewBaseCollection("overlay_error_writes")
	writes.Fields.Add(
		&core.TextField{Name: "user", Required: true, Max: 15},
		// "YYYY-MM-DDTHH:MM"
		&core.TextField{Name: "minute", Required: true, Max: 16},
		&core.NumberField{Name: "writes"},
	)
	writes.AddIndex("idx_overlay_error_writes_bucket", true, "user, minute", "")
	return app.Save(writes)
}
