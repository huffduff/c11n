package hooks

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/pocketbase/pocketbase/apis"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/security"
)

const (
	// CookieName is the httpOnly session cookie the proxy turns into an
	// Authorization header.
	CookieName = "c11n_session"

	// isoLayout is JavaScript's Date.toISOString(), which the API has always
	// answered with.
	isoLayout = "2006-01-02T15:04:05.000Z"

	idAlphabet    = "abcdefghijklmnopqrstuvwxyz0123456789"
	passAlphabet  = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
	tokenAlphabet = passAlphabet + "-_"
)

// SafeNext reports whether raw is a same-origin path safe to redirect to, and
// returns it. "" means unsafe: callers drop `next` (or fall back to "/").
//
// The rules, in order: at most 2048 bytes; no C0 control characters or DEL; no
// backslash; starts with exactly one "/". Control characters matter because a
// Location holding a literal TAB is parsed by Chromium with the tab stripped,
// so `/<TAB>/evil` lands on `//evil`; a backslash is normalised to "/" by the
// WHATWG parser (`/\evil` -> `//evil`).
func SafeNext(raw string) string {
	if raw == "" || len(raw) > 2048 {
		return ""
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f || raw[i] == '\\' {
			return ""
		}
	}
	if raw[0] != '/' || (len(raw) > 1 && raw[1] == '/') {
		return ""
	}
	return raw
}

// SessionCookieSecure is true unless the public origin is plain http: set
// explicitly, or derived by `serve` from a loopback --http (a local run, see
// config.ResolvePublicURL). Unset on any other bind, and https, keep Secure,
// so a deployment that forgets C11N_PUBLIC_URL gets the safe flag rather than
// a year-long bearer token that rides plain http. Chromium stores a Secure
// cookie on http://127.0.0.1 anyway; WebKit does not, which is why a local
// http run must not be Secure.
func (h *Hooks) SessionCookieSecure() bool {
	return !strings.HasPrefix(strings.ToLower(h.cfg.PublicURL), "http://")
}

func (h *Hooks) sessionCookie(value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     CookieName,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		Secure:   h.SessionCookieSecure(),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	}
}

// setSessionCookie mints a real PocketBase auth token for the user (static, so
// non-refreshable: the cookie's lifetime is the session's lifetime) and sets
// the cookie. Claim and renewal both come through here so they cannot drift
// apart: a renewal that dropped Secure would silently downgrade the bearer.
func (h *Hooks) setSessionCookie(e *core.RequestEvent, user *core.Record) error {
	ttl := time.Duration(h.cfg.SessionTTLDays) * 24 * time.Hour
	token, err := user.NewStaticAuthToken(ttl)
	if err != nil {
		return err
	}
	e.SetCookie(h.sessionCookie(token, h.cfg.SessionTTLDays*86400))
	return nil
}

func (h *Hooks) clearSessionCookie(e *core.RequestEvent) {
	e.SetCookie(h.sessionCookie("", -1))
}

// renewalAfterSeconds is how old a session must be before it is renewed:
// min(24h, TTL/2). A day suits the year-long default, but a one-day TTL would
// otherwise renew only in its last second or never. The min also keeps the
// threshold below the TTL for every legal value, so a fresh token is never
// immediately stale.
func renewalAfterSeconds(ttlDays int) float64 {
	if ttlDays <= 0 {
		return 86400
	}
	half := float64(ttlDays) * 86400 / 2
	if half < 86400 {
		return half
	}
	return 86400
}

// sessionNeedsRenewal derives the decision from the presented token alone, so
// two devices on one account keep their own clocks. Static tokens carry `exp`
// and were minted with the configured TTL, so exp - TTL is this token's issue
// time. Raising the TTL makes older tokens look older than they are, so they
// renew once and settle on the new lifetime; harmless, and why no clock is
// stored.
func sessionNeedsRenewal(token string, ttlDays int, now time.Time) bool {
	claims, err := security.ParseUnverifiedJWT(token)
	if err != nil {
		return false
	}
	exp, ok := claims["exp"].(float64)
	if !ok || exp <= 0 {
		return false
	}
	issuedAt := exp - float64(ttlDays)*86400
	return float64(now.UnixNano())/1e9-issuedAt >= renewalAfterSeconds(ttlDays)
}

// sessionToken returns the FIRST c11n_session cookie's value. The proxy's rule
// is the same (Go's r.Cookie returns the first match); iterating to the end
// would let a page set a second cookie and choose which identity is validated.
func sessionToken(r *http.Request) string {
	for _, part := range strings.Split(r.Header.Get("Cookie"), ";") {
		part = strings.TrimSpace(part)
		if strings.HasPrefix(part, CookieName+"=") {
			return strings.TrimPrefix(part, CookieName+"=")
		}
	}
	return ""
}

// userFromToken resolves a session token to a `users` record. FindAuthRecordByToken
// also accepts a `_superusers` token, so the collection is asserted: an admin
// token in the cookie must not be a valid session for the gate.
func userFromToken(app core.App, token string) *core.Record {
	if token == "" {
		return nil
	}
	record, err := app.FindAuthRecordByToken(token, core.TokenTypeAuth)
	if err != nil || record == nil || record.Collection().Name != "users" {
		return nil
	}
	return record
}

// callerOf classifies the request's identity. A superuser request can also
// carry e.Auth (the _superusers record), so the flag is checked first.
func callerOf(e *core.RequestEvent) (superuser bool, user *core.Record) {
	if e.HasSuperuserAuth() {
		return true, nil
	}
	if e.Auth != nil && e.Auth.Collection().Name == "users" {
		return false, e.Auth
	}
	return false, nil
}

type refusal struct {
	status  int
	message string
}

// sameOriginJSON guards the state-changing POSTs: the media type must be
// exactly application/json (a cross-site form cannot send it, and setting it
// from script needs a CORS preflight these routes never grant), and Origin must
// be this deployment's origin or Sec-Fetch-Site must say same-origin. Both are
// browser-controlled, so curl and server-side forgers are refused.
//
// The origin is C11N_PUBLIC_URL when set, else the Host the request arrived on
// (with the scheme the edge reports).
func (h *Hooks) sameOriginJSON(e *core.RequestEvent, unsupported, forbidden string) *refusal {
	mediaType := strings.ToLower(strings.TrimSpace(strings.SplitN(e.Request.Header.Get("Content-Type"), ";", 2)[0]))
	if mediaType != "application/json" {
		return &refusal{http.StatusUnsupportedMediaType, unsupported}
	}
	origin := h.cfg.PublicURL
	if origin == "" {
		origin = h.requestOrigin(e)
	}
	got := e.Request.Header.Get("Origin")
	if !(got != "" && got == origin) && e.Request.Header.Get("Sec-Fetch-Site") != "same-origin" {
		return &refusal{http.StatusForbidden, forbidden}
	}
	return nil
}

// requestOrigin is scheme://host as this request arrived.
func (h *Hooks) requestOrigin(e *core.RequestEvent) string {
	scheme := "http"
	if e.IsTLS() {
		scheme = "https"
	}
	if fp := e.Request.Header.Get("X-Forwarded-Proto"); fp != "" {
		scheme = strings.TrimSpace(strings.Split(fp, ",")[0])
	}
	return scheme + "://" + e.Request.Host
}

// dropRealtimeClients closes a user's open SSE streams. Rotating tokenKey ends
// the next HTTP request, but an SSE connection is authenticated once and never
// re-checked: without this a revoked account keeps receiving new comments live
// until it reconnects. Unregistering discards the client, which closes its
// channel and ends the stream.
func dropRealtimeClients(app core.App, userID string) int {
	if userID == "" {
		return 0
	}
	broker := app.SubscriptionsBroker()
	dropped := 0
	for id, client := range broker.Clients() {
		auth, _ := client.Get(apis.RealtimeClientAuthKey).(*core.Record)
		if auth != nil && auth.Id == userID {
			broker.Unregister(id)
			dropped++
		}
	}
	return dropped
}

func msg(e *core.RequestEvent, status int, message string) error {
	return e.JSON(status, map[string]any{"message": message})
}

// str stringifies a decoded JSON value the way the routes treat request
// fields: absent is "", everything else is its text.
func str(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	default:
		return fmt.Sprint(t)
	}
}
