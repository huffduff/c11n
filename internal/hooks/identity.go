package hooks

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/pocketbase/pocketbase/tools/security"
	"github.com/pocketbase/pocketbase/tools/types"

	"github.com/huffduff/c11n/internal/migrations"
)

const noStore = "private, no-store"

// Identity for c11n: roles, invites, magic links and the proxy session
// (ADR 0006, ADR 0008).
//
//	POST /api/c11n/invite              copy-link invite
//	POST /api/c11n/auth/claim          single-use claim, sets the cookie
//	GET  /api/c11n/session             the gate's target
//	GET  /api/c11n/me                  what the overlay calls
//	POST /api/c11n/auth/logout         sign out everywhere
//	POST /api/c11n/auth/renew          sliding session
//	GET  /api/c11n/members             roster (every member)
//	POST /api/c11n/members/{id}/revoke revoke a member
//
// Every route resolves the user from the cookie the same way, and every route
// rejects anything that is not a `users` record: FindAuthRecordByToken accepts
// a `_superusers` token too, so an admin token in the cookie would otherwise
// be a valid session for the gate.
func (h *Hooks) registerIdentityRoutes(r *router.Router[*core.RequestEvent]) {
	r.POST("/api/c11n/invite", h.invite)
	r.POST("/api/c11n/auth/claim", h.claim)
	r.GET("/api/c11n/session", h.session)
	r.GET("/api/c11n/me", h.me)
	r.POST("/api/c11n/auth/logout", h.logout)
	r.POST("/api/c11n/auth/renew", h.renew)
	r.GET("/api/c11n/members", h.members)
	r.POST("/api/c11n/members/{id}/revoke", h.revoke)
}

func requestBody(e *core.RequestEvent) map[string]any {
	info, err := e.RequestInfo()
	if err != nil || info.Body == nil {
		return map[string]any{}
	}
	return info.Body
}

func nowISO() string { return time.Now().UTC().Format(isoLayout) }

// spendUnusedInvites marks every unused link of a user spent. Every unused link
// is a credential, so a re-invite and a revoke both close them. PocketBase
// stores an unset date as ” (not NULL), so `usedAt IS NULL` alone never
// matches a fresh invite.
func spendUnusedInvites(app core.App, userID string) error {
	_, err := app.DB().
		NewQuery("UPDATE invites SET usedAt = {:now} WHERE user = {:uid} AND (usedAt IS NULL OR usedAt = '')").
		Bind(dbx.Params{"now": nowISO(), "uid": userID}).
		Execute()
	return err
}

// mintInvite stores a single-use invite and returns the raw token. 43 draws
// from a 64-symbol alphabet is 258 bits (the same string a 32-byte base64url
// encoding gives). Only the sha256 is stored, so a database dump cannot mint a
// session.
func (h *Hooks) mintInvite(app core.App, email, role, userID, invitedBy string) (token string, invite *core.Record, err error) {
	collection, err := app.FindCollectionByNameOrId("invites")
	if err != nil {
		return "", nil, err
	}
	token = security.RandomStringWithAlphabet(43, tokenAlphabet)
	invite = core.NewRecord(collection)
	invite.Set("email", email)
	invite.Set("role", role)
	invite.Set("user", userID)
	if invitedBy != "" {
		invite.Set("invitedBy", invitedBy)
	}
	invite.Set("tokenHash", security.SHA256(token))
	invite.Set("expiresAt", time.Now().UTC().Add(time.Duration(h.cfg.LinkTTLHours)*time.Hour).Format(isoLayout))
	return token, invite, app.Save(invite)
}

func (h *Hooks) inviteLink(e *core.RequestEvent, token string) string {
	origin := h.cfg.PublicURL
	if origin == "" {
		scheme := "http://"
		if e.IsTLS() {
			scheme = "https://"
		}
		origin = scheme + e.Request.Host
	}
	// The token is in the FRAGMENT, not the query: a fragment is never sent to
	// a server, so neither PocketBase's request log nor the next page's
	// Referer can see it. The sign-in page reads location.hash and POSTs it.
	return origin + "/__c11n/auth/#t=" + token
}

// invite is the copy-link invite. ADR 0006 MVP: always return the link, never
// send mail.
//
// ADR 0008's rows: owner may invite owner/team/client, team may invite client
// only, client and agent may not. A superuser bypasses the table (break-glass,
// and what the e2e fixtures and the CLI use). The team restriction is enforced
// on the requested role AND on the role the target already has, so a team
// member cannot demote or promote an existing team/owner account by
// re-inviting it.
func (h *Hooks) invite(e *core.RequestEvent) error {
	superuser, caller := callerOf(e)
	if !superuser && caller == nil {
		return msg(e, http.StatusUnauthorized, "sign in to invite")
	}
	// `disabled` is enforced on every identity route. A revoked account whose
	// token predates the tokenKey rotation must not use a live token to invite
	// -- least of all itself: the targeted UPDATE below clears `disabled`.
	if caller != nil && caller.GetBool("disabled") {
		return msg(e, http.StatusForbidden, "this account is disabled")
	}

	body := requestBody(e)
	email := strings.ToLower(strings.TrimSpace(str(body["email"])))
	role := strings.TrimSpace(str(body["role"]))
	name := normalizeName(str(body["name"]))
	if email == "" || strings.Index(email, "@") <= 0 {
		return msg(e, http.StatusBadRequest, "a valid email is required")
	}
	if name != "" {
		if problem := validName(name); problem != "" {
			return msg(e, http.StatusBadRequest, problem)
		}
	}
	if !contains(migrations.Roles, role) {
		return msg(e, http.StatusBadRequest, "role must be one of "+strings.Join(migrations.Roles, "/"))
	}

	// A missing target is the normal case (a first invite), not an error.
	target, err := e.App.FindFirstRecordByFilter("users", "email = {:email}", dbx.Params{"email": email})
	if err != nil {
		target = nil
	}

	if !superuser {
		switch caller.GetString("role") {
		case "owner":
			// any role, any target
		case "team":
			if role != "client" {
				return msg(e, http.StatusForbidden, "team members can only invite clients")
			}
			if target != nil && target.GetString("role") != "client" {
				return msg(e, http.StatusForbidden, "team members cannot change an existing "+target.GetString("role")+" user")
			}
		default:
			return msg(e, http.StatusForbidden, "your role cannot invite")
		}

		// Per-inviter quota, so one compromised owner/team account cannot mint
		// an unbounded pile of long-lived links. Counted from `invites` itself.
		// Superusers are exempt. A failed count must not block a normal invite.
		since := time.Now().UTC().Add(-time.Hour).Format(types.DefaultDateLayout)
		recent, err := e.App.CountRecords("invites", dbx.NewExp(
			"invitedBy = {:id} AND created >= {:since}", dbx.Params{"id": caller.Id, "since": since}))
		if err == nil && int(recent) >= h.cfg.InviteRatePerHour {
			return msg(e, http.StatusTooManyRequests,
				fmt.Sprintf("invite rate limit reached (%d/hour); try again later", h.cfg.InviteRatePerHour))
		}
	}

	// An owner is not revocable (ADR 0008), so the invite route must not
	// demote one first, or owner -> client via re-invite would make the
	// account revocable through the front door.
	if !superuser && target != nil && target.GetString("role") == "owner" && role != "owner" {
		return msg(e, http.StatusForbidden, "an owner's role cannot be changed by an invite")
	}

	invitedBy := ""
	if caller != nil {
		invitedBy = caller.Id
	}
	target, token, invite, err := h.issueInvite(e.App, email, name, role, target, invitedBy)
	if err != nil {
		return err
	}
	// Re-read: an existing user was changed with a targeted UPDATE, so the
	// record in hand still has the old role and disabled flag.
	if fresh, err := e.App.FindRecordById("users", target.Id); err == nil {
		h.broadcastMember(e.App, fresh)
	}
	return e.JSON(http.StatusOK, map[string]any{
		"link":      h.inviteLink(e, token),
		"expiresAt": invite.GetDateTime("expiresAt").Time().UTC().Format(isoLayout),
		"user":      target.Id,
		"role":      role,
	})
}

// issueInvite is the invite's write path, shared by the route and the
// `c11n invite` command: create or re-enable the user with role, close their
// older unused links, mint a new one. Authorization is the caller's job.
// target is the existing user, or nil.
//
// name is the inviter's suggestion ("" for none) and applies to a NEW user
// only: an existing user may have chosen their own name, and an invite must
// not overwrite it. Without one the users create hook derives it from the
// email. Either way the person confirms or changes it on first sign-in
// (nameConfirmed).
func (h *Hooks) issueInvite(app core.App, email, name, role string, target *core.Record, invitedBy string) (*core.Record, string, *core.Record, error) {
	if target != nil {
		// Targeted UPDATE, never a full-record save: a save built from a
		// snapshot read before a concurrent revoke would write disabled=false
		// and the OLD tokenKey back, silently undoing the revoke.
		if _, err := app.DB().
			NewQuery("UPDATE users SET role = {:role}, verified = 1, disabled = 0 WHERE id = {:id}").
			Bind(dbx.Params{"role": role, "id": target.Id}).
			Execute(); err != nil {
			return nil, "", nil, err
		}
	} else {
		users, err := app.FindCollectionByNameOrId("users")
		if err != nil {
			return nil, "", nil, err
		}
		target = core.NewRecord(users)
		target.Set("email", email)
		target.Set("name", name)
		target.Set("role", role)
		target.Set("verified", true)
		// An unusable random password: password auth is off, but an auth
		// record still needs one, and a non-guessable value keeps a rollback
		// from becoming a way in.
		target.SetPassword(security.RandomStringWithAlphabet(40, passAlphabet))
		if err := app.Save(target); err != nil {
			return nil, "", nil, err
		}
	}

	// A re-invite revokes the user's older UNUSED links; otherwise "send me a
	// fresh link" silently widens the window instead of narrowing it. Runs
	// before the new row exists, so it cannot mark the new link used.
	if err := spendUnusedInvites(app, target.Id); err != nil {
		return nil, "", nil, err
	}

	token, invite, err := h.mintInvite(app, email, role, target.Id, invitedBy)
	if err != nil {
		return nil, "", nil, err
	}
	return target, token, invite, nil
}

// claim is the single-use claim. Public (no auth): the token in the body is
// the credential. The proxy rewrites /__c11n/auth/claim here.
//
// It is a POST, not the GET link: links are minted as .../#t=<token>, and a
// fragment is never sent to any server, so the request logger and the next
// page's Referer never see the token. GET is also not a safe verb for a
// single-use action: Slackbot, Outlook Safe Links and every unfurler GET a
// pasted link before a human clicks it, so when GET was the claim the unfurler
// burned the invite.
//
// Single use is ONE conditional UPDATE, not read-then-save: usedAt is written
// only when still empty, and the affected-row count says whether this call
// won. SQLite serialises writers, so with N parallel claims exactly one gets 1.
// The link is marked used BEFORE the session is minted: if minting then fails
// the link is spent (a retry costs one more link), while the reverse order
// would leave a window where a token works twice.
func (h *Hooks) claim(e *core.RequestEvent) error {
	// Every failure is the same answer: 410, no cookie. The class is in the
	// status, so a script can tell a spent link from a malformed request.
	fail := func(message string) error { return msg(e, http.StatusGone, message) }

	if r := h.sameOriginJSON(e, "claim requires application/json", "cross-origin claim refused"); r != nil {
		return msg(e, r.status, r.message)
	}

	body := requestBody(e)
	rawToken := strings.TrimSpace(str(body["t"]))
	if rawToken == "" {
		return fail("missing token")
	}

	// An unknown token is indistinguishable from a deleted one.
	invite, err := e.App.FindFirstRecordByFilter("invites", "tokenHash = {:h}", dbx.Params{"h": security.SHA256(rawToken)})
	if err != nil {
		return fail("invalid or unknown link")
	}
	if !invite.GetDateTime("usedAt").IsZero() || !invite.GetDateTime("expiresAt").Time().After(time.Now()) {
		return fail("link expired or already used")
	}

	// Check the account BEFORE spending the link: a disabled account's link
	// must not be burnt by a claim that could never succeed.
	user, err := e.App.FindRecordById("users", invite.GetString("user"))
	if err != nil {
		return fail("invite has no user")
	}
	if user.GetBool("disabled") {
		return fail("account disabled")
	}

	res, err := e.App.DB().
		NewQuery("UPDATE invites SET usedAt = {:now} WHERE id = {:id} AND (usedAt IS NULL OR usedAt = '')").
		Bind(dbx.Params{"now": nowISO(), "id": invite.Id}).
		Execute()
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		// Someone else won the race between the read above and this write.
		return fail("link expired or already used")
	}

	// Fail closed: no cookie on a half-minted session. The link is spent, so
	// the user needs a fresh invite; the alternative is a 200 with no session,
	// which the page would follow into a 302 loop.
	if err := h.setSessionCookie(e, user); err != nil {
		e.App.Logger().Error("c11n claim: could not mint a session", "error", err.Error())
		return msg(e, http.StatusInternalServerError, "could not start a session")
	}

	next := SafeNext(str(body["next"]))
	if next == "" {
		next = "/"
	}
	// The page does the navigation: a POST response cannot be a 302 the
	// browser follows without turning the claim into a replayable navigation.
	return e.JSON(http.StatusOK, map[string]any{"redirect": next})
}

// session is the in-process gate's target. Its answers (200, 401 and the 302 to
// the sign-in page) are relayed by the gate, and a cached "you're signed in"
// must never be replayable after the session ends.
func (h *Hooks) session(e *core.RequestEvent) error {
	e.Response.Header().Set("Cache-Control", noStore)

	user := userFromToken(e.App, sessionToken(e.Request))
	// A revoked account: its tokenKey was rotated, so a live token should
	// already fail verification; this is the belt for a token minted before a
	// superuser flipped the flag by hand. Same answer as "no session".
	if user != nil && user.GetBool("disabled") {
		user = nil
	}

	accept := e.Request.Header.Get("Accept")
	wantsHTML := strings.Contains(accept, "text/html")

	if user != nil {
		role := user.GetString("role")
		// ADR 0008: the agent is API-only. It reads comments and writes
		// replies through the API but must not browse the reviewed site, so an
		// HTML document request is refused (the overlay never loads).
		if role == "agent" && wantsHTML {
			return msg(e, http.StatusForbidden, "the agent role is API-only")
		}
		e.Response.Header().Set("X-C11n-User", user.Id)
		e.Response.Header().Set("X-C11n-Role", role)
		return e.JSON(http.StatusOK, map[string]any{"id": user.Id, "role": role})
	}

	if !wantsHTML {
		return msg(e, http.StatusUnauthorized, "no session")
	}

	// The gate sets X-Forwarded-Uri to the ORIGINAL request URI; a direct call
	// has none, so fall back to this request's own.
	original := e.Request.Header.Get("X-Forwarded-Uri")
	if original == "" {
		original = e.Request.URL.Path
		if q := e.Request.URL.RawQuery; q != "" {
			original += "?" + q
		}
	}
	// The URI is attacker-influenced (it is whatever path the browser asked
	// for), so it goes through the same validator as `next`; an unsafe value is
	// DROPPED rather than redirected to.
	location := "/__c11n/auth/?reason=expired"
	if safe := SafeNext(original); safe != "" {
		location += "&next=" + encodeURIComponent(safe)
	}
	return e.Redirect(http.StatusFound, location)
}

// encodeURIComponent matches JavaScript's, which the redirect has always used.
func encodeURIComponent(s string) string {
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

func (h *Hooks) me(e *core.RequestEvent) error {
	token := ""
	authorization := e.Request.Header.Get("Authorization")
	if len(authorization) >= 7 && strings.EqualFold(authorization[:7], "bearer ") {
		token = strings.TrimSpace(authorization[7:])
	} else if authorization != "" {
		token = strings.TrimSpace(authorization)
	}
	if token == "" {
		// The same cookie the session route reads: the overlay's browser sends it.
		token = sessionToken(e.Request)
	}
	if token == "" {
		return msg(e, http.StatusUnauthorized, "not signed in")
	}
	user := userFromToken(e.App, token)
	if user == nil || user.GetBool("disabled") {
		return msg(e, http.StatusUnauthorized, "not signed in")
	}
	return e.JSON(http.StatusOK, me{
		ID:            user.Id,
		Email:         user.GetString("email"),
		Name:          user.GetString("name"),
		Role:          user.GetString("role"),
		NameConfirmed: user.GetBool("nameConfirmed"),
		// Tell the page whether THIS session is old enough to renew: the token
		// owns its issue time, so one device's renewal cannot reset another's.
		Renew: sessionNeedsRenewal(token, h.cfg.SessionTTLDays, time.Now()),
	})
}

// logout clears the cookie AND rotates the user's tokenKey: clearing alone
// would leave a copied cookie working for the rest of its life. Rotating
// invalidates every token ever minted for them ("sign out everywhere"), which
// is the right blast radius for a session whose bearer may have leaked.
//
// Best effort: a missing or already-invalid cookie still gets the clearing
// Set-Cookie, because "log out" must always end signed out locally.
func (h *Hooks) logout(e *core.RequestEvent) error {
	if user := userFromToken(e.App, sessionToken(e.Request)); user != nil {
		// Targeted UPDATE, not Save: a full save from this snapshot could
		// write back a pre-revoke disabled/tokenKey.
		user.RefreshTokenKey()
		if fresh := user.GetString("tokenKey"); fresh != "" {
			if _, err := e.App.DB().
				NewQuery("UPDATE users SET tokenKey = {:tk} WHERE id = {:id}").
				Bind(dbx.Params{"tk": fresh, "id": user.Id}).
				Execute(); err != nil {
				e.App.Logger().Error("c11n logout: could not rotate the token key", "error", err.Error())
			}
			// An open realtime stream is authenticated once and never
			// re-checked, so close this caller's streams too.
			if n := dropRealtimeClients(e.App, user.Id); n > 0 {
				fmt.Printf("c11n: logout closed %d realtime client(s)\n", n)
			}
			h.presence.forget(user.Id)
		}
	}
	// Max-Age<0 with the same name/path/attributes as the session cookie: a
	// cookie is only cleared when every attribute matches.
	h.clearSessionCookie(e)
	return e.NoContent(http.StatusNoContent)
}

// renew issues a fresh full-lifetime token for a live session. The overlay
// calls it once per page load, only when /me said `renew: true`.
//
// The token is VALIDATED first, so a revoked session (tokenKey rotated, or
// `disabled`) is never renewed; otherwise a revoked cookie could keep itself
// alive forever. A copy of the OLD token stays valid until its own exp: revoke,
// not renewal, is the kill switch (ADR 0006, amended).
func (h *Hooks) renew(e *core.RequestEvent) error {
	e.Response.Header().Set("Cache-Control", noStore)
	if r := h.sameOriginJSON(e, "this route requires application/json", "cross-origin request refused"); r != nil {
		return msg(e, r.status, r.message)
	}

	token := sessionToken(e.Request)
	if token == "" {
		return msg(e, http.StatusUnauthorized, "not signed in")
	}
	user := userFromToken(e.App, token)
	if user == nil || user.GetBool("disabled") {
		return msg(e, http.StatusUnauthorized, "not signed in")
	}

	if !sessionNeedsRenewal(token, h.cfg.SessionTTLDays, time.Now()) {
		return e.JSON(http.StatusOK, map[string]any{"renewed": false})
	}

	// Re-read before writing anything: this closes the gap where a revoke
	// lands between the first validation and the cookie write.
	if recheck := userFromToken(e.App, token); recheck == nil || recheck.GetBool("disabled") {
		return msg(e, http.StatusUnauthorized, "not signed in")
	}

	if err := h.setSessionCookie(e, user); err != nil {
		return msg(e, http.StatusInternalServerError, "could not renew the session")
	}
	return e.JSON(http.StatusOK, map[string]any{
		"renewed":   true,
		"expiresAt": time.Now().UTC().Add(time.Duration(h.cfg.SessionTTLDays) * 24 * time.Hour).Format(isoLayout),
	})
}

// members lists up to 500 members plus `hasMore`, for every member (ADR 0008:
// everyone sees everyone, emails included; roles only decide who may invite
// and revoke). One deployment per site means the list is that project's
// stakeholders anyway (ADR 0005).
func (h *Hooks) members(e *core.RequestEvent) error {
	e.Response.Header().Set("Cache-Control", noStore)
	superuser, caller := callerOf(e)
	if !superuser && caller == nil {
		return msg(e, http.StatusUnauthorized, "sign in to list members")
	}
	if caller != nil {
		if caller.GetBool("disabled") {
			return msg(e, http.StatusForbidden, "this account is disabled")
		}
		if caller.GetString("role") == "" {
			return msg(e, http.StatusForbidden, "this account has no role")
		}
	}

	// One past the cap, so `hasMore` is a fact, not a guess.
	users, err := e.App.FindRecordsByFilter("users", "", "role,email", 501, 0)
	if err != nil {
		users = nil
	}
	hasMore := len(users) > 500
	if hasMore {
		users = users[:500]
	}
	items := make([]member, 0, len(users))
	for _, u := range users {
		items = append(items, memberOf(u))
	}
	return e.JSON(http.StatusOK, map[string]any{"items": items, "hasMore": hasMore})
}

// revoke rotates the target's tokenKey (invalidating every token ever minted
// for them), sets `disabled` so claim/renew/links stay shut until a re-invite,
// and marks their unused invite links spent. owner: team/client/agent; team:
// client only; nobody revokes an owner, and nobody revokes themselves.
func (h *Hooks) revoke(e *core.RequestEvent) error {
	e.Response.Header().Set("Cache-Control", noStore)
	if r := h.sameOriginJSON(e, "this route requires application/json", "cross-origin request refused"); r != nil {
		return msg(e, r.status, r.message)
	}

	superuser, caller := callerOf(e)
	if !superuser && caller == nil {
		return msg(e, http.StatusUnauthorized, "sign in to revoke")
	}
	if caller != nil && caller.GetBool("disabled") {
		return msg(e, http.StatusForbidden, "this account is disabled")
	}

	targetID := e.Request.PathValue("id")
	if targetID == "" {
		return msg(e, http.StatusBadRequest, "a member id is required")
	}
	target, err := e.App.FindRecordById("users", targetID)
	if err != nil {
		return msg(e, http.StatusNotFound, "no such member")
	}

	if caller != nil {
		if target.Id == caller.Id {
			// Also covers the owner: ending your own session is Logout, and a
			// self-revoke would leave the owner with no way back in.
			return msg(e, http.StatusForbidden, "you cannot revoke yourself")
		}
		targetRole := target.GetString("role")
		switch caller.GetString("role") {
		case "owner":
			if targetRole == "owner" {
				return msg(e, http.StatusForbidden, "an owner account cannot be revoked")
			}
		case "team":
			if targetRole != "client" {
				return msg(e, http.StatusForbidden, "team members can only revoke clients")
			}
		default:
			return msg(e, http.StatusForbidden, "your role cannot revoke members")
		}
	}

	// ONE targeted UPDATE, never a Save of the record read above: a save
	// writes every column from that snapshot, so a concurrent renew/claim/
	// invite that read the same row first could write disabled=false and the
	// OLD tokenKey back afterwards. A single UPDATE cannot lose that race.
	oldKey := target.GetString("tokenKey")
	fresh, err := e.App.FindRecordById("users", targetID)
	if err != nil {
		return msg(e, http.StatusInternalServerError, "could not revoke the member")
	}
	fresh.RefreshTokenKey()
	freshKey := fresh.GetString("tokenKey")
	if freshKey == "" {
		return msg(e, http.StatusInternalServerError, "could not revoke the member")
	}
	if _, err := e.App.DB().
		NewQuery("UPDATE users SET disabled = 1, tokenKey = {:tk} WHERE id = {:id}").
		Bind(dbx.Params{"tk": freshKey, "id": targetID}).
		Execute(); err != nil {
		return msg(e, http.StatusInternalServerError, "could not revoke the member")
	}

	// Re-read: a 200 must mean the revoke is actually on the row.
	confirmed, err := e.App.FindRecordById("users", targetID)
	if err != nil || !confirmed.GetBool("disabled") ||
		confirmed.GetString("tokenKey") != freshKey || confirmed.GetString("tokenKey") == oldKey {
		return msg(e, http.StatusInternalServerError, "could not verify the revoke")
	}

	// Kill the target's OPEN realtime streams: the rotation ends the next HTTP
	// request, but an SSE connection authenticated before it is never
	// re-checked.
	closed := dropRealtimeClients(e.App, targetID)
	if closed > 0 {
		fmt.Printf("c11n: revoke closed %d realtime client(s)\n", closed)
	}
	h.presence.forget(targetID)
	h.broadcastMember(e.App, confirmed)

	// The session is already dead; a leftover unused link is harmless because
	// claim refuses a disabled account.
	_ = spendUnusedInvites(e.App, target.Id)

	return e.JSON(http.StatusOK, map[string]any{"disabled": true, "user": target.Id, "realtimeClosed": closed})
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
