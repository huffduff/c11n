package hooks

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/pocketbase/pocketbase/tools/security"
	"github.com/pocketbase/pocketbase/tools/types"
)

// maxAnchorMetaBytes caps comments.anchorMeta at create time. It is a hook and
// not a field maxSize on purpose: PocketBase validates the WHOLE record on every
// save, so one pre-existing row with a larger anchorMeta would make every later
// update of that row fail, even as a superuser. The field stays at its 50 KB
// storage limit and this is the only cap; the field is immutable after create,
// so an update never needs to re-check it.
const maxAnchorMetaBytes = 4096

// anchorMeta is what the overlay's createAnchor captures for every comment
// (packages/overlay/src/lib/anchor.ts AnchorMeta). Every field is required: a
// comment always comes from a picked element, so a record without one of them
// is not a comment the overlay can show.
type anchorMeta struct {
	Tag              *string   `json:"tag"`
	Text             *string   `json:"text"`
	Rect             *jsonRect `json:"rect"`
	Viewport         *jsonSize `json:"viewport"`
	DevicePixelRatio *float64  `json:"devicePixelRatio"`
	UserAgent        *string   `json:"userAgent"`
}

type jsonRect struct {
	X, Y, Width, Height *float64
}

type jsonSize struct {
	Width, Height *float64
}

// validateAnchorMeta reports the first missing or mistyped field of raw, or
// "" when it is a complete anchorMeta.
func validateAnchorMeta(raw []byte) string {
	var m anchorMeta
	if err := json.Unmarshal(raw, &m); err != nil {
		return "anchorMeta must be an object with tag, text, rect, viewport, devicePixelRatio and userAgent"
	}
	switch {
	case m.Tag == nil || *m.Tag == "":
		return "anchorMeta.tag is required"
	case m.Text == nil:
		return "anchorMeta.text is required"
	case m.Rect == nil || m.Rect.X == nil || m.Rect.Y == nil || m.Rect.Width == nil || m.Rect.Height == nil:
		return "anchorMeta.rect needs x, y, width and height"
	case m.Viewport == nil || m.Viewport.Width == nil || m.Viewport.Height == nil:
		return "anchorMeta.viewport needs width and height"
	case m.DevicePixelRatio == nil || *m.DevicePixelRatio <= 0:
		return "anchorMeta.devicePixelRatio must be a positive number"
	case m.UserAgent == nil:
		return "anchorMeta.userAgent is required"
	}
	return ""
}

// privateUserFields never leave the collection API except to a superuser.
var privateUserFields = []string{"email", "emailVisibility", "verified", "disabled", "nameConfirmed"}

func badRequest(message string) error { return router.NewBadRequestError(message, nil) }

// changed reports whether a field differs from its stored value. Both sides
// are compared as strings so an echoed 0/"0" or null/"" does not look like a
// change; relation fields normalise to a string id and seq to a number.
func changed(original, current *core.Record, field string) bool {
	return fieldText(original, field) != fieldText(current, field)
}

func fieldText(r *core.Record, field string) string {
	v := r.Get(field)
	if v == nil {
		return ""
	}
	if s, ok := v.(interface{ String() string }); ok {
		return s.String()
	}
	return r.GetString(field)
}

// stampEdit makes editedAt server-owned. A body edit stamps it; otherwise the
// stored value is restored, so a client value is ignored and not rejected (an
// echoed full-record PUT must still succeed) and the field stays un-forgeable
// and un-clearable. Compared against the stored row: a PATCH that echoes an
// unchanged body is not an edit. `updated` cannot answer this, because
// resolve/reopen bump it without touching the text.
func stampEdit(record *core.Record) {
	original := record.Original()
	if changed(original, record, "body") {
		record.Set("editedAt", time.Now().UTC().Format(isoLayout))
		return
	}
	record.Set("editedAt", original.Get("editedAt"))
}

// registerRecordHooks installs the per-record guards (ADR 0008, S2).
//
// Author, project, seq, path, selector and anchorMeta (comments) and author and
// comment (replies) are immutable after create. Why a hook and not a rule: an
// API rule can only say "this body must not contain field X". That is a
// blocklist with two holes: a field the rule forgets is writable by anyone, and
// the author branch must allow every field so the author can edit their body,
// including `author` and `project`. Comparing against the stored row closes
// both. (The rule is not even a complete blocklist: `field+` modifiers on text
// and json fields pass `:isset` checks and PocketBase silently ignores them.)
//
// 400, not 403: an immutable field in the body is a malformed request, not a
// permission problem. Superusers are exempt: repairing a mis-set seq, author or
// comment is an admin job, and the exemption is HasSuperuserAuth (a superuser
// request carries no @request.auth record, so the rule strings never see it).
func (h *Hooks) registerRecordHooks(app core.App) {
	// users: every member may view every user (the collection's viewRule), so
	// what a view says is decided here. PocketBase runs enrich hooks on direct
	// reads, on expanded relations (`expand=author`) and on realtime messages,
	// so this one hook covers every way a users record leaves through the
	// collection API. There is no exemption for your own record or for
	// owner/team: the overlay reads itself from /api/c11n/me and the roster
	// from /api/c11n/members, which are not enriched. `email` is hidden
	// explicitly rather than trusting `emailVisibility` to stay false.
	app.OnRecordEnrich("users").BindFunc(func(e *core.RecordEnrichEvent) error {
		if e.RequestInfo == nil || !e.RequestInfo.HasSuperuserAuth() {
			e.Record.Hide(privateUserFields...)
		}
		return e.Next()
	})

	// users: a user cannot change their own privileged fields.
	app.OnRecordUpdateRequest("users").BindFunc(func(e *core.RecordRequestEvent) error {
		if e.HasSuperuserAuth() {
			return e.Next()
		}
		// `users.updateRule` only says `id = @request.auth.id`, so without this
		// any signed-in user could PATCH {"role":"owner"} through the proxy
		// with nothing but the cookie. `verified` and `email` are closed for
		// the same reason: promoting yourself to a verified account, or moving
		// the record onto someone else's address, are privilege changes.
		original := e.Record.Original()
		for _, field := range []string{"role", "verified", "email", "disabled"} {
			if changed(original, e.Record, field) {
				return badRequest(field + " cannot be changed by the account itself")
			}
		}
		// `name` and `nameConfirmed` stay self-service. The name rules are in
		// the save hook below, so they hold for every writer.
		return e.Next()
	})

	// users: a display name always exists and is clean, whoever writes it (a
	// self-service PATCH, an invite, the admin UI). OnRecordCreate/Update run
	// before PocketBase validates the record, so a create without a name gets
	// one from its email before `Required` is checked. 400 on the API (the
	// request hooks turn a returned error into one); an error on a direct save.
	app.OnRecordCreate("users").BindFunc(func(e *core.RecordEvent) error {
		name := normalizeName(e.Record.GetString("name"))
		if name == "" {
			name = nameFromEmail(e.Record.GetString("email"))
		}
		if problem := validName(name); problem != "" {
			return badRequest(problem)
		}
		e.Record.Set("name", name)
		return e.Next()
	})
	app.OnRecordUpdate("users").BindFunc(func(e *core.RecordEvent) error {
		name := normalizeName(e.Record.GetString("name"))
		if problem := validName(name); problem != "" {
			return badRequest(problem)
		}
		e.Record.Set("name", name)
		return e.Next()
	})

	// users: default role and normalised email. `users.role` is a required
	// select and PocketBase selects have no default, so a user created with no
	// role (a fixture, a superuser in the admin UI) gets the least privileged
	// one. createRule is nil, so only a superuser or a route creates users at
	// all. The email is normalised BEFORE Next so PocketBase's own validation
	// sees the trimmed, lowercased value, and one address cannot exist in two
	// casings.
	app.OnRecordCreateRequest("users").BindFunc(func(e *core.RecordRequestEvent) error {
		if email := strings.ToLower(strings.TrimSpace(e.Record.GetString("email"))); email != "" {
			e.Record.Set("email", email)
		}
		if e.Record.GetString("role") == "" {
			e.Record.Set("role", "client")
		}
		return e.Next()
	})

	app.OnRecordCreateRequest("comments").BindFunc(func(e *core.RecordRequestEvent) error {
		// The field's Required flag only refuses empty JSON; the shape is ours,
		// and it holds for superusers too: the overlay reads every row, so a
		// row it cannot render must not exist at all.
		raw, _ := e.Record.GetRaw("anchorMeta").(types.JSONRaw)
		if problem := validateAnchorMeta(raw); problem != "" {
			return badRequest(problem)
		}
		if e.HasSuperuserAuth() {
			return e.Next()
		}
		// A JSON field's raw value is its encoded bytes, so the length is the
		// real UTF-8 byte size. Superusers may exceed it (repairs, and the
		// oversized row scripts/check-anchor-meta.mjs seeds).
		if len(raw) > maxAnchorMetaBytes {
			return badRequest(fmt.Sprintf("anchorMeta exceeds %d bytes (%d)", maxAnchorMetaBytes, len(raw)))
		}
		// editedAt is server-owned from the first write: a client cannot create
		// a comment that already claims to be edited.
		e.Record.Set("editedAt", "")
		return e.Next()
	})

	app.OnRecordCreateRequest("replies").BindFunc(func(e *core.RecordRequestEvent) error {
		if !e.HasSuperuserAuth() {
			e.Record.Set("editedAt", "")
		}
		return e.Next()
	})

	app.OnRecordUpdateRequest("comments").BindFunc(func(e *core.RecordRequestEvent) error {
		if e.HasSuperuserAuth() {
			return e.Next()
		}
		original := e.Record.Original()
		for _, field := range []string{"author", "project", "seq", "path", "selector", "anchorMeta"} {
			if changed(original, e.Record, field) {
				return badRequest(field + " is immutable")
			}
		}
		stampEdit(e.Record)
		return e.Next()
	})

	app.OnRecordUpdateRequest("replies").BindFunc(func(e *core.RecordRequestEvent) error {
		if e.HasSuperuserAuth() {
			return e.Next()
		}
		original := e.Record.Original()
		for _, field := range []string{"author", "comment"} {
			if changed(original, e.Record, field) {
				return badRequest(field + " is immutable")
			}
		}
		stampEdit(e.Record)
		return e.Next()
	})

	// Assign a monotonic per-project `seq` on creation. This runs in
	// OnRecordCreateExecute, which fires INSIDE the request's create
	// transaction, and it queries through e.App, the transaction-bound app.
	// That is what makes the counter update atomic without opening a
	// transaction of our own: SQLite has a single writer, and calling Next
	// (whose save goes through the OUTER app) from inside RunInTransaction
	// deadlocked the first create and wedged every later write. NEVER nest
	// RunInTransaction here.
	//
	// The counter is incremented FIRST, in one statement: the upsert takes
	// SQLite's write lock before the value is read. `next` is the last seq
	// handed out, so the upsert's inserted value (1) and its increment both
	// yield the seq to use.
	app.OnRecordCreateExecute("comments").BindFunc(func(e *core.RecordEvent) error {
		var seq int
		err := e.App.DB().
			NewQuery("INSERT INTO comment_counters (id, project, next) VALUES ({:id}, {:project}, 1) " +
				"ON CONFLICT(project) DO UPDATE SET next = next + 1 RETURNING next").
			Bind(dbx.Params{
				"id":      security.RandomStringWithAlphabet(15, idAlphabet),
				"project": e.Record.GetString("project"),
			}).
			Row(&seq)
		if err != nil {
			e.App.Logger().Error("comment seq counter failed",
				"project", e.Record.GetString("project"), "error", err.Error())
			return err
		}
		e.Record.Set("seq", seq)
		return e.Next()
	})
}
