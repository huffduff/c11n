package hooks

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/pocketbase/pocketbase/apis"
	"github.com/pocketbase/pocketbase/core"

	// PocketBase's system migrations (the users and _superusers collections) are
	// registered by importing this package; pocketbase.New does it for the binary.
	_ "github.com/pocketbase/pocketbase/migrations"

	_ "github.com/huffduff/c11n/internal/migrations"
)

type env struct {
	t   *testing.T
	app *core.BaseApp
	h   *Hooks
	mux http.Handler
	su  string // superuser token, minted on first use
}

func newEnv(t *testing.T, vars map[string]string) *env {
	t.Helper()
	app := core.NewBaseApp(core.BaseAppConfig{DataDir: t.TempDir()})
	if err := app.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = app.ResetBootstrapState() })
	if err := app.RunAllMigrations(); err != nil {
		t.Fatal(err)
	}
	cfg := LoadConfig(func(k string) string { return vars[k] }, func(string, ...any) {})
	h := Register(app, cfg)

	router, err := apis.NewRouter(app)
	if err != nil {
		t.Fatal(err)
	}
	h.registerIdentityRoutes(router)
	router.POST("/api/c11n/errors", h.overlayError)
	mux, err := router.BuildMux()
	if err != nil {
		t.Fatal(err)
	}
	return &env{t: t, app: app, h: h, mux: mux}
}

type req struct {
	method, path, body, auth, cookie string
	headers                          map[string]string
}

func (v *env) do(r req) *httptest.ResponseRecorder {
	v.t.Helper()
	httpReq := httptest.NewRequest(r.method, r.path, strings.NewReader(r.body))
	httpReq.Host = "review.test"
	if r.body != "" {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	if r.auth != "" {
		httpReq.Header.Set("Authorization", r.auth)
	}
	if r.cookie != "" {
		httpReq.Header.Set("Cookie", CookieName+"="+r.cookie)
	}
	for k, val := range r.headers {
		httpReq.Header.Set(k, val)
	}
	rec := httptest.NewRecorder()
	v.mux.ServeHTTP(rec, httpReq)
	return rec
}

// same marks a request as the sign-in page itself would make it.
var same = map[string]string{"Sec-Fetch-Site": "same-origin"}

func (v *env) superuser() string {
	v.t.Helper()
	col, err := v.app.FindCollectionByNameOrId(core.CollectionNameSuperusers)
	if err != nil {
		v.t.Fatal(err)
	}
	rec := core.NewRecord(col)
	rec.Set("email", "root@c11n.test")
	rec.SetPassword("0123456789")
	if err := v.app.Save(rec); err != nil {
		v.t.Fatal(err)
	}
	tok, err := rec.NewAuthToken()
	if err != nil {
		v.t.Fatal(err)
	}
	return tok
}

func (v *env) user(email, role string) (*core.Record, string) {
	v.t.Helper()
	col, _ := v.app.FindCollectionByNameOrId("users")
	rec := core.NewRecord(col)
	rec.Set("email", email)
	rec.Set("role", role)
	rec.Set("verified", true)
	rec.SetPassword("0123456789")
	if err := v.app.Save(rec); err != nil {
		v.t.Fatal(err)
	}
	tok, err := rec.NewAuthToken()
	if err != nil {
		v.t.Fatal(err)
	}
	return rec, tok
}

func decode(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	out := map[string]any{}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("body %q: %v", rec.Body.String(), err)
	}
	return out
}

func wantStatus(t *testing.T, rec *httptest.ResponseRecorder, want int) {
	t.Helper()
	if rec.Code != want {
		t.Fatalf("status = %d, want %d: %s", rec.Code, want, rec.Body.String())
	}
}

func sessionCookie(t *testing.T, rec *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	for _, c := range rec.Result().Cookies() {
		if c.Name == CookieName {
			return c
		}
	}
	t.Fatalf("no %s cookie; headers=%v", CookieName, rec.Header())
	return nil
}

func TestSafeNext(t *testing.T) {
	ok := []string{"/", "/pricing", "/a?b=1#c", "/%2F"}
	bad := []string{"", "//evil", "/\\evil", "https://evil", "evil", "/\t/evil", "/\n", "/\x00", "/\x7f", "/" + strings.Repeat("a", 2048)}
	for _, s := range ok {
		if SafeNext(s) != s {
			t.Errorf("SafeNext(%q) refused", s)
		}
	}
	for _, s := range bad {
		if SafeNext(s) != "" {
			t.Errorf("SafeNext(%q) accepted", s)
		}
	}
}

// tokenAged builds a JWT whose payload carries exp, as if minted ageSeconds ago
// with a lifetime of ttlDays. The signature is irrelevant: renewal reads claims
// only, but the header must be real JSON for the parser.
func tokenAged(ageSeconds float64, ttlDays int) string {
	exp := float64(time.Now().Unix()) - ageSeconds + float64(ttlDays)*86400
	payload, _ := json.Marshal(jwt.MapClaims{"exp": exp})
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	signature := base64.RawURLEncoding.EncodeToString([]byte("signature"))
	return header + "." + base64.RawURLEncoding.EncodeToString(payload) + "." + signature
}

func TestSessionRenewalWindow(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name string
		tok  string
		ttl  int
		want bool
	}{
		{"fresh year token", tokenAged(3600, 365), 365, false},
		{"year token past a day", tokenAged(25*3600, 365), 365, true},
		{"one-day TTL fresh", tokenAged(0, 1), 1, false},
		{"one-day TTL before half", tokenAged(11*3600, 1), 1, false},
		{"one-day TTL after half", tokenAged(13*3600, 1), 1, true},
		// Minted under a 1-day TTL, now 365: renews once, harmless.
		{"raised TTL renews", tokenAged(60, 1), 365, true},
		{"not a jwt", "not-a-jwt", 365, false},
		{"garbage payload", "a.b.c", 365, false},
	}
	for _, tc := range cases {
		if got := sessionNeedsRenewal(tc.tok, tc.ttl, now); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
	if renewalAfterSeconds(365) != 86400 || renewalAfterSeconds(2) != 86400 || renewalAfterSeconds(1) != 43200 {
		t.Error("renewal window must be min(24h, TTL/2)")
	}
}

func TestLoadConfigFallsBackAndWarns(t *testing.T) {
	var warned []string
	cfg := LoadConfig(func(k string) string {
		return map[string]string{
			"C11N_SESSION_TTL_DAYS": "abc",
			"C11N_LINK_TTL_HOURS":   "9999",
			"C11N_PUBLIC_URL":       " https://review.test/// ",
			"C11N_BACKUP_KEEP":      "0",
		}[k]
	}, func(f string, a ...any) { warned = append(warned, f) })
	if cfg.SessionTTLDays != 365 || cfg.LinkTTLHours != 72 || cfg.InviteRatePerHour != 30 || cfg.Backup.Keep != 14 {
		t.Errorf("defaults not applied: %+v", cfg)
	}
	if len(warned) != 3 {
		t.Errorf("want 3 warnings, got %d", len(warned))
	}
	if cfg.PublicURL != "https://review.test" {
		t.Errorf("normalisation: %q", cfg.PublicURL)
	}
	if !(&Hooks{cfg: cfg}).SessionCookieSecure() {
		t.Error("an https public URL keeps Secure")
	}
	if (&Hooks{cfg: Config{PublicURL: "http://127.0.0.1:18080"}}).SessionCookieSecure() {
		t.Error("only an explicit http URL turns Secure off")
	}
	if !(&Hooks{}).SessionCookieSecure() {
		t.Error("an unset public URL must stay Secure")
	}
}

// TestIdentityFlow walks invite -> claim -> me -> gate -> logout.
func TestIdentityFlow(t *testing.T) {
	v := newEnv(t, map[string]string{"C11N_PUBLIC_URL": "http://review.test"})
	su := v.superuser()

	rec := v.do(req{method: "POST", path: "/api/c11n/invite", auth: su, body: `{"email":"  Ann@Example.com ","role":"client"}`})
	wantStatus(t, rec, 200)
	invite := decode(t, rec)
	link, _ := invite["link"].(string)
	if !strings.HasPrefix(link, "http://review.test/__c11n/auth/#t=") {
		t.Fatalf("link = %q", link)
	}
	rawToken := strings.SplitN(link, "#t=", 2)[1]

	// The CSRF guards on claim.
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + rawToken + `"}`,
		headers: map[string]string{"Content-Type": "text/plain", "Sec-Fetch-Site": "same-origin"}}), 415)
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + rawToken + `"}`}), 403)
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"nope"}`, headers: same}), 410)

	rec = v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + rawToken + `","next":"//evil"}`, headers: same})
	wantStatus(t, rec, 200)
	if got := decode(t, rec)["redirect"]; got != "/" {
		t.Errorf("unsafe next must fall back to /, got %v", got)
	}
	cookie := sessionCookie(t, rec)
	if !cookie.HttpOnly || cookie.Secure || cookie.Path != "/" || cookie.SameSite != http.SameSiteLaxMode {
		t.Errorf("cookie attributes: %+v (Secure must be off for an http public URL)", cookie)
	}

	// Single use: the second claim loses.
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + rawToken + `"}`, headers: same}), 410)

	rec = v.do(req{method: "GET", path: "/api/c11n/me", cookie: cookie.Value})
	wantStatus(t, rec, 200)
	me := decode(t, rec)
	if me["email"] != "ann@example.com" || me["role"] != "client" || me["renew"] != false {
		t.Errorf("me = %v", me)
	}

	// The gate: identity headers on a live session, a redirect for anonymous HTML.
	rec = v.do(req{method: "GET", path: "/api/c11n/session", cookie: cookie.Value, headers: map[string]string{"Accept": "text/html"}})
	wantStatus(t, rec, 200)
	if rec.Header().Get("X-C11n-Role") != "client" || rec.Header().Get("X-C11n-User") == "" {
		t.Errorf("gate headers: %v", rec.Header())
	}
	rec = v.do(req{method: "GET", path: "/api/c11n/session", headers: map[string]string{"Accept": "text/html", "X-Forwarded-Uri": "/pricing?utm=1"}})
	wantStatus(t, rec, 302)
	if loc := rec.Header().Get("Location"); loc != "/__c11n/auth/?reason=expired&next=%2Fpricing%3Futm%3D1" {
		t.Errorf("Location = %q", loc)
	}
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/session", headers: map[string]string{"Accept": "*/*"}}), 401)

	// A superuser token in the cookie is not a session.
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/me", cookie: su}), 401)

	// Logout rotates the key: the copied cookie dies, not just the local one.
	rec = v.do(req{method: "POST", path: "/api/c11n/auth/logout", cookie: cookie.Value})
	wantStatus(t, rec, 204)
	if c := sessionCookie(t, rec); c.MaxAge >= 0 || !c.HttpOnly {
		t.Errorf("logout cookie must clear: %+v", c)
	}
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/me", cookie: cookie.Value}), 401)
}

func TestAgentCannotBrowse(t *testing.T) {
	v := newEnv(t, nil)
	_, tok := v.user("bot@example.com", "agent")
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/session", cookie: tok, headers: map[string]string{"Accept": "text/html"}}), 403)
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/session", cookie: tok, headers: map[string]string{"Accept": "application/json"}}), 200)
}

func TestInviteRoleMatrix(t *testing.T) {
	v := newEnv(t, nil)
	_, owner := v.user("owner@example.com", "owner")
	_, team := v.user("team@example.com", "team")
	_, client := v.user("client@example.com", "client")

	invite := func(tok, email, role string) int {
		return v.do(req{method: "POST", path: "/api/c11n/invite", auth: tok, body: `{"email":"` + email + `","role":"` + role + `"}`}).Code
	}
	if c := invite("", "x@example.com", "client"); c != 401 {
		t.Errorf("anonymous = %d", c)
	}
	if c := invite(client, "x@example.com", "client"); c != 403 {
		t.Errorf("client = %d", c)
	}
	if c := invite(team, "x@example.com", "team"); c != 403 {
		t.Errorf("team inviting team = %d", c)
	}
	if c := invite(team, "x@example.com", "client"); c != 200 {
		t.Errorf("team inviting client = %d", c)
	}
	if c := invite(team, "owner@example.com", "client"); c != 403 {
		t.Errorf("team re-inviting an owner = %d", c)
	}
	if c := invite(owner, "y@example.com", "owner"); c != 200 {
		t.Errorf("owner inviting owner = %d", c)
	}
	// An owner cannot be demoted by a re-invite.
	if c := invite(owner, "owner@example.com", "client"); c != 403 {
		t.Errorf("owner demoting an owner = %d", c)
	}
	if c := invite(owner, "z@example.com", "wizard"); c != 400 {
		t.Errorf("bad role = %d", c)
	}
}

func TestInviteRateLimit(t *testing.T) {
	v := newEnv(t, map[string]string{"C11N_INVITE_RATE_PER_HOUR": "2"})
	_, owner := v.user("owner@example.com", "owner")
	for i, want := range []int{200, 200, 429} {
		email := string(rune('a'+i)) + "@example.com"
		if got := v.do(req{method: "POST", path: "/api/c11n/invite", auth: owner, body: `{"email":"` + email + `","role":"client"}`}).Code; got != want {
			t.Fatalf("invite %d = %d, want %d", i, got, want)
		}
	}
}

func TestRevoke(t *testing.T) {
	v := newEnv(t, nil)
	ownerRec, owner := v.user("owner@example.com", "owner")
	teamRec, team := v.user("team@example.com", "team")
	clientRec, client := v.user("client@example.com", "client")

	revoke := func(tok, id string) int {
		return v.do(req{method: "POST", path: "/api/c11n/members/" + id + "/revoke", auth: tok, headers: same, body: "{}"}).Code
	}
	if c := revoke(team, teamRec.Id); c != 403 {
		t.Errorf("revoking yourself = %d", c)
	}
	if c := revoke(team, ownerRec.Id); c != 403 {
		t.Errorf("team revoking an owner = %d", c)
	}
	if c := revoke(owner, ownerRec.Id); c != 403 {
		t.Errorf("owner revoking an owner = %d", c)
	}
	if c := revoke(owner, "nope"); c != 404 {
		t.Errorf("unknown member = %d", c)
	}
	// No same-origin proof: refused before anything else.
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/members/" + clientRec.Id + "/revoke", auth: owner, body: "{}"}), 403)

	// The invite link outstanding for the client is spent by the revoke.
	rec := v.do(req{method: "POST", path: "/api/c11n/invite", auth: owner, body: `{"email":"client@example.com","role":"client"}`})
	wantStatus(t, rec, 200)
	rawToken := strings.SplitN(decode(t, rec)["link"].(string), "#t=", 2)[1]

	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/me", cookie: client}), 200)
	if c := revoke(team, clientRec.Id); c != 200 {
		t.Fatalf("team revoking a client = %d", c)
	}
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/me", cookie: client}), 401)
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + rawToken + `"}`, headers: same}), 410)

	rec = v.do(req{method: "GET", path: "/api/c11n/members", auth: owner})
	wantStatus(t, rec, 200)
	var disabled bool
	for _, it := range decode(t, rec)["items"].([]any) {
		if m := it.(map[string]any); m["email"] == "client@example.com" {
			disabled, _ = m["disabled"].(bool)
		}
	}
	if !disabled {
		t.Error("the roster must show the revoked member as disabled")
	}
	// The revoked client is signed out; a client in good standing reads the roster.
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/members", auth: client}), 401)
	_, other := v.user("other@example.com", "client")
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/members", auth: other}), 200)

	// Re-inviting restores the account.
	rec = v.do(req{method: "POST", path: "/api/c11n/invite", auth: owner, body: `{"email":"client@example.com","role":"client"}`})
	wantStatus(t, rec, 200)
	rawToken = strings.SplitN(decode(t, rec)["link"].(string), "#t=", 2)[1]
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + rawToken + `"}`, headers: same}), 200)
}

func TestRenew(t *testing.T) {
	v := newEnv(t, nil)
	rec, _ := v.user("ann@example.com", "client")
	fresh, _ := rec.NewStaticAuthToken(365 * 24 * time.Hour)

	rec2 := v.do(req{method: "POST", path: "/api/c11n/auth/renew", cookie: fresh, headers: same, body: "{}"})
	wantStatus(t, rec2, 200)
	if decode(t, rec2)["renewed"] != false {
		t.Error("a fresh token must not renew")
	}
	// A token whose exp - TTL is two days ago is old enough.
	old, _ := rec.NewStaticAuthToken(363 * 24 * time.Hour)
	rec2 = v.do(req{method: "POST", path: "/api/c11n/auth/renew", cookie: old, headers: same, body: "{}"})
	wantStatus(t, rec2, 200)
	if decode(t, rec2)["renewed"] != true {
		t.Fatalf("an old token must renew: %s", rec2.Body.String())
	}
	if c := sessionCookie(t, rec2); c.MaxAge != 365*86400 {
		t.Errorf("renewed cookie max-age = %d", c.MaxAge)
	}
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/renew", headers: same, body: "{}"}), 401)
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/renew", cookie: old, body: "{}"}), 403)
}

// testAnchorMeta is a complete anchorMeta, as the overlay's createAnchor
// captures it.
const testAnchorMeta = `{"tag":"h1","text":"Title","rect":{"x":0,"y":0,"width":100,"height":20},` +
	`"viewport":{"width":1280,"height":720},"devicePixelRatio":1,"userAgent":"go-test"}`

// commentJSON is a create body for a comment on / by author, with a complete
// anchorMeta unless extra supplies its own.
func commentJSON(project, author, extra string) string {
	meta := `,"anchorMeta":` + testAnchorMeta
	if strings.Contains(extra, `"anchorMeta"`) {
		meta = ""
	}
	return `{"project":"` + project + `","path":"/","selector":"h1","body":"hi","author":"` + author + `"` + meta + extra + `}`
}

func (v *env) project() string {
	v.t.Helper()
	p, err := v.app.FindFirstRecordByFilter("projects", "slug = 'default'")
	if err != nil {
		v.t.Fatal(err)
	}
	return p.Id
}

func TestCommentsSeqAndImmutability(t *testing.T) {
	v := newEnv(t, nil)
	owner, ownerTok := v.user("owner@example.com", "owner")
	client, clientTok := v.user("client@example.com", "client")
	_, agentTok := v.user("bot@example.com", "agent")
	project := v.project()

	create := func(tok, author, extra string) *httptest.ResponseRecorder {
		return v.do(req{method: "POST", path: "/api/collections/comments/records", auth: tok,
			body: commentJSON(project, author, extra)})
	}

	first := create(clientTok, client.Id, "")
	wantStatus(t, first, 200)
	second := create(clientTok, client.Id, "")
	wantStatus(t, second, 200)
	if decode(t, first)["seq"] != float64(1) || decode(t, second)["seq"] != float64(2) {
		t.Errorf("seq = %v, %v", decode(t, first)["seq"], decode(t, second)["seq"])
	}
	if decode(t, first)["editedAt"] != "" {
		t.Errorf("a new comment is never edited: %v", decode(t, first)["editedAt"])
	}
	id := decode(t, first)["id"].(string)

	// The agent never posts top-level comments; nobody posts as someone else.

	if c := create(agentTok, client.Id, "").Code; c == 200 {
		t.Errorf("agent create = %d", c)
	}
	if c := create(clientTok, owner.Id, "").Code; c == 200 {
		t.Errorf("posting as someone else = %d", c)
	}
	// anchorMeta is capped at create time.
	withText := func(n int) string {
		return `,"anchorMeta":` + strings.Replace(testAnchorMeta, `"Title"`, `"`+strings.Repeat("a", n)+`"`, 1)
	}
	if c := create(clientTok, client.Id, withText(5000)).Code; c != 400 {
		t.Errorf("oversized anchorMeta = %d", c)
	}
	wantStatus(t, create(clientTok, client.Id, withText(3000)), 200)
	// A client-claimed editedAt on create is dropped.
	rec := create(clientTok, client.Id, `,"editedAt":"2020-01-01 00:00:00.000Z"`)
	wantStatus(t, rec, 200)
	if decode(t, rec)["editedAt"] != "" {
		t.Errorf("client editedAt survived create: %v", decode(t, rec)["editedAt"])
	}

	patch := func(tok, body string) *httptest.ResponseRecorder {
		return v.do(req{method: "PATCH", path: "/api/collections/comments/records/" + id, auth: tok, body: body})
	}
	// Author: an unchanged echo succeeds; a real change to an immutable field is 400.
	wantStatus(t, patch(clientTok, `{"seq":1,"author":"`+client.Id+`","path":"/"}`), 200)
	if c := patch(clientTok, `{"path":"/other"}`).Code; c != 400 {
		t.Errorf("changing path = %d", c)
	}
	if c := patch(clientTok, `{"seq":99}`).Code; c != 400 {
		t.Errorf("changing seq = %d", c)
	}

	// editedAt is stamped only on a real body edit.
	rec = patch(clientTok, `{"resolved":true}`)
	wantStatus(t, rec, 200)
	if decode(t, rec)["editedAt"] != "" {
		t.Errorf("resolving must not stamp editedAt: %v", decode(t, rec)["editedAt"])
	}
	rec = patch(clientTok, `{"body":"changed"}`)
	wantStatus(t, rec, 200)
	if decode(t, rec)["editedAt"] == "" {
		t.Error("a body edit must stamp editedAt")
	}
	stamped := decode(t, rec)["editedAt"]
	rec = patch(clientTok, `{"resolved":false,"editedAt":"2020-01-01 00:00:00.000Z"}`)
	wantStatus(t, rec, 200)
	if decode(t, rec)["editedAt"] != stamped {
		t.Errorf("a client-sent editedAt must be ignored; got %v want %v", decode(t, rec)["editedAt"], stamped)
	}

	// Owner may resolve someone else's thread, but not rewrite it.
	wantStatus(t, patch(ownerTok, `{"resolved":true}`), 200)
	if c := patch(ownerTok, `{"body":"hijack"}`).Code; c == 200 {
		t.Errorf("owner editing the body = %d", c)
	}
	// An agent never resolves (and cannot even read through a role-less token).
	if c := patch(agentTok, `{"resolved":true}`).Code; c == 200 {
		t.Errorf("agent resolving = %d", c)
	}
	// Only the author or an owner deletes.
	_, otherTok := v.user("other@example.com", "client")
	if c := v.do(req{method: "DELETE", path: "/api/collections/comments/records/" + id, auth: otherTok}).Code; c == 204 {
		t.Errorf("a stranger deleted a comment")
	}
	wantStatus(t, v.do(req{method: "DELETE", path: "/api/collections/comments/records/" + id, auth: ownerTok}), 204)
}

// TestAnchorMetaIsRequired: a comment always comes from a picked element, so
// the API refuses one without a complete anchorMeta, superusers included (the
// overlay must be able to render every row).
func TestAnchorMetaIsRequired(t *testing.T) {
	v := newEnv(t, nil)
	client, tok := v.user("client@example.com", "client")
	project := v.project()
	create := func(auth, meta string) *httptest.ResponseRecorder {
		body := `{"project":"` + project + `","path":"/","selector":"h1","body":"hi","author":"` + client.Id + `"` + meta + `}`
		return v.do(req{method: "POST", path: "/api/collections/comments/records", auth: auth, body: body})
	}
	without := func(field string) string {
		var m map[string]any
		_ = json.Unmarshal([]byte(testAnchorMeta), &m)
		delete(m, field)
		b, _ := json.Marshal(m)
		return `,"anchorMeta":` + string(b)
	}

	wantStatus(t, create(tok, `,"anchorMeta":`+testAnchorMeta), 200)

	refused := map[string]string{
		"missing":          "",
		"null":             `,"anchorMeta":null`,
		"empty object":     `,"anchorMeta":{}`,
		"not an object":    `,"anchorMeta":"h1"`,
		"no tag":           without("tag"),
		"no text":          without("text"),
		"no rect":          without("rect"),
		"no viewport":      without("viewport"),
		"no dpr":           without("devicePixelRatio"),
		"no userAgent":     without("userAgent"),
		"partial rect":     `,"anchorMeta":` + strings.Replace(testAnchorMeta, `"height":20`, `"h":20`, 1),
		"zero dpr":         `,"anchorMeta":` + strings.Replace(testAnchorMeta, `"devicePixelRatio":1`, `"devicePixelRatio":0`, 1),
		"rect as a string": `,"anchorMeta":` + strings.Replace(testAnchorMeta, `{"x":0,"y":0,"width":100,"height":20}`, `"0,0,100,20"`, 1),
	}
	for name, meta := range refused {
		if rec := create(tok, meta); rec.Code != 400 {
			t.Errorf("%s: create = %d, want 400: %s", name, rec.Code, rec.Body.String())
		}
	}

	su := v.superuser()
	wantStatus(t, create(su, ""), 400)
	wantStatus(t, create(su, `,"anchorMeta":{"tag":"h1"}`), 400)
	// ...but the size cap is the API's only: a superuser may store a big one.
	big := strings.Replace(testAnchorMeta, `"Title"`, `"`+strings.Repeat("a", 5000)+`"`, 1)
	wantStatus(t, create(su, `,"anchorMeta":`+big), 200)
}

func TestDisabledAccountLosesTheDataPlane(t *testing.T) {
	v := newEnv(t, nil)
	rec, tok := v.user("ann@example.com", "client")

	// A failing list rule answers 200 with an empty list, so count the items.
	items := func(collection string) int {
		res := v.do(req{method: "GET", path: "/api/collections/" + collection + "/records", auth: tok})
		if res.Code != 200 {
			return 0
		}
		return len(decode(t, res)["items"].([]any))
	}
	if items("projects") != 1 {
		t.Fatalf("an active account must see the default project, saw %d", items("projects"))
	}

	if _, err := v.app.DB().NewQuery("UPDATE users SET disabled = 1 WHERE id = {:id}").
		Bind(map[string]any{"id": rec.Id}).Execute(); err != nil {
		t.Fatal(err)
	}
	if n := items("projects"); n != 0 {
		t.Errorf("a disabled account still lists %d project(s)", n)
	}
	wantStatus(t, v.do(req{method: "GET", path: "/api/c11n/me", cookie: tok}), 401)
}

func TestUsersCannotSelfPromote(t *testing.T) {
	v := newEnv(t, nil)
	rec, tok := v.user("ann@example.com", "client")
	path := "/api/collections/users/records/" + rec.Id
	for _, body := range []string{`{"role":"owner"}`, `{"email":"x@example.com"}`, `{"verified":false}`, `{"disabled":false}`} {
		if c := v.do(req{method: "PATCH", path: path, auth: tok, body: body}).Code; c == 200 {
			t.Errorf("self-PATCH %s succeeded", body)
		}
	}
	wantStatus(t, v.do(req{method: "PATCH", path: path, auth: tok, body: `{"name":"Ann"}`}), 200)
	if c := v.do(req{method: "PATCH", path: path, auth: tok, body: `{"name":"` + strings.Repeat("a", 81) + `"}`}).Code; c == 200 {
		t.Errorf("an 81-char name = %d", c)
	}
	// A name cannot be blanked, and whitespace is folded.
	for _, blank := range []string{`""`, `"   "`, `"\n\t"`} {
		if c := v.do(req{method: "PATCH", path: path, auth: tok, body: `{"name":` + blank + `}`}).Code; c == 200 {
			t.Errorf("a blank name %s = %d", blank, c)
		}
	}
	got := decode(t, v.do(req{method: "PATCH", path: path, auth: tok, body: `{"name":"  Ann \n  Lee ","nameConfirmed":true}`}))
	if got["name"] != "Ann Lee" {
		t.Errorf("normalized name = %q", got["name"])
	}
	me := decode(t, v.do(req{method: "GET", path: "/api/c11n/me", auth: tok}))
	if me["nameConfirmed"] != true {
		t.Errorf("nameConfirmed is self-service: me = %v", me)
	}
	// Public signup is closed.
	if c := v.do(req{method: "POST", path: "/api/collections/users/records", body: `{"email":"new@example.com","password":"0123456789","passwordConfirm":"0123456789"}`}).Code; c == 200 {
		t.Errorf("anonymous signup = %d", c)
	}
}

func TestUserCreateNormalisesAndDefaultsRole(t *testing.T) {
	v := newEnv(t, nil)
	su := v.superuser()
	rec := v.do(req{method: "POST", path: "/api/collections/users/records", auth: su,
		body: `{"email":"  Mixed@Example.COM ","password":"0123456789","passwordConfirm":"0123456789"}`})
	wantStatus(t, rec, 200)
	got := decode(t, rec)
	if got["email"] != "mixed@example.com" || got["role"] != "client" {
		t.Errorf("created user = %v", got)
	}
	// No name given: derived from the email, never empty.
	if got["name"] != "Mixed" || got["nameConfirmed"] != false {
		t.Errorf("default name = %v, confirmed = %v", got["name"], got["nameConfirmed"])
	}
}

func TestNameFromEmail(t *testing.T) {
	for email, want := range map[string]string{
		"jane.doe@x.test":        "Jane Doe",
		"j.smith+review@x.test":  "J Smith",
		"design-team@x.test":     "Design Team",
		"ann_lee@x.test":         "Ann Lee",
		"info@x.test":            "Info",
		"élodie@x.test":          "Élodie",
		"1234@x.test":            "1234",
		"...@x.test":             "...",
		"@x.test":                "Reviewer",
		strings.Repeat("a", 100): strings.Repeat("A", 1) + strings.Repeat("a", 79),
	} {
		if got := nameFromEmail(email); got != want {
			t.Errorf("nameFromEmail(%q) = %q, want %q", email, got, want)
		}
	}
}

// TestInviteName: the inviter may name a new user; an existing user's name is
// theirs and survives any re-invite.
func TestInviteName(t *testing.T) {
	v := newEnv(t, nil)
	_, owner := v.user("owner@example.com", "owner")
	invite := func(body string) *httptest.ResponseRecorder {
		return v.do(req{method: "POST", path: "/api/c11n/invite", auth: owner, body: body})
	}
	nameOf := func(email string) string {
		u, err := v.app.FindAuthRecordByEmail("users", email)
		if err != nil {
			t.Fatal(err)
		}
		return u.GetString("name")
	}

	wantStatus(t, invite(`{"email":"jane.doe@example.com","role":"client"}`), 200)
	if n := nameOf("jane.doe@example.com"); n != "Jane Doe" {
		t.Errorf("derived = %q", n)
	}
	wantStatus(t, invite(`{"email":"kim@example.com","role":"client","name":" Kim  Park "}`), 200)
	if n := nameOf("kim@example.com"); n != "Kim Park" {
		t.Errorf("named = %q", n)
	}
	wantStatus(t, invite(`{"email":"kim@example.com","role":"client","name":"Not Kim"}`), 200)
	if n := nameOf("kim@example.com"); n != "Kim Park" {
		t.Errorf("a re-invite renamed the user to %q", n)
	}
	wantStatus(t, invite(`{"email":"long@example.com","role":"client","name":"`+strings.Repeat("x", 81)+`"}`), 400)
}

func TestErrorBeacon(t *testing.T) {
	v := newEnv(t, nil)
	_, tok := v.user("ann@example.com", "client")
	post := func(auth, body string, h map[string]string) *httptest.ResponseRecorder {
		return v.do(req{method: "POST", path: "/api/c11n/errors", auth: auth, body: body, headers: h})
	}
	wantStatus(t, post("", `{"message":"boom"}`, same), 401)
	wantStatus(t, post(tok, `{"message":"boom"}`, nil), 403)
	wantStatus(t, post(tok, `{"message":"   "}`, same), 400)

	rec := post(tok, `{"message":"boom","stack":"at x","context":"api.request","count":3}`, same)
	wantStatus(t, rec, 200)
	if got := decode(t, rec); got["deduped"] != false || got["count"] != float64(3) {
		t.Errorf("first report = %v", got)
	}
	// The same error folds into one row with a summed count.
	rec = post(tok, `{"message":"boom","stack":"at x","context":"api.request","count":2,"url":"/p"}`, same)
	wantStatus(t, rec, 200)
	if got := decode(t, rec); got["deduped"] != true || got["count"] != float64(5) {
		t.Errorf("second report = %v", got)
	}
	// A different context is a different finding.
	rec = post(tok, `{"message":"boom","stack":"at x","context":"vue:render"}`, same)
	if decode(t, rec)["deduped"] != false {
		t.Error("a different context must not dedupe")
	}
	// The count claim is clamped at 1000 per request.
	rec = post(tok, `{"message":"huge","count":99999999}`, same)
	if decode(t, rec)["count"] != float64(1000) {
		t.Errorf("count = %v", decode(t, rec)["count"])
	}

	n, _ := v.app.CountRecords("overlay_errors")
	if n != 3 {
		t.Errorf("rows = %d, want 3", n)
	}
}

func TestErrorBeaconWriteBudget(t *testing.T) {
	v := newEnv(t, nil)
	_, tok := v.user("ann@example.com", "client")
	var last int
	for i := 0; i < 61; i++ {
		last = v.do(req{method: "POST", path: "/api/c11n/errors", auth: tok, headers: same, body: `{"message":"loop"}`}).Code
	}
	if last != 429 {
		t.Errorf("the 61st write in a minute = %d, want 429", last)
	}
}

// TestInviteFromCLI: the operator's `c11n invite` mints a link the claim route
// accepts, keeps an existing role by default, re-enables a revoked user and
// closes their older links, like the route.
func TestInviteFromCLI(t *testing.T) {
	v := newEnv(t, map[string]string{"C11N_PUBLIC_URL": "http://review.test"})
	const origin = "https://review.test"

	inv, err := v.h.InviteFromCLI(v.app, origin, "  Ann@Example.com ", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if inv.Email != "ann@example.com" || inv.Name != "Ann" || inv.Role != "client" || inv.PreviousRole != "" {
		t.Errorf("new user: %+v", inv)
	}
	if !strings.HasPrefix(inv.Link, "https://review.test/__c11n/auth/#t=") {
		t.Fatalf("link = %q", inv.Link)
	}
	first := strings.SplitN(inv.Link, "#t=", 2)[1]

	// Promote, then a no-role re-invite keeps the new role.
	// A name on a re-invite does not rename an existing user.
	if inv, err = v.h.InviteFromCLI(v.app, origin, "ann@example.com", "Someone Else", "owner"); err != nil || inv.Role != "owner" || inv.PreviousRole != "client" || inv.Name != "Ann" {
		t.Fatalf("promote: %+v %v", inv, err)
	}
	if _, err := v.app.DB().NewQuery("UPDATE users SET disabled = 1 WHERE email = 'ann@example.com'").Execute(); err != nil {
		t.Fatal(err)
	}
	if inv, err = v.h.InviteFromCLI(v.app, origin, "ann@example.com", "", ""); err != nil || inv.Role != "owner" {
		t.Fatalf("keep role: %+v %v", inv, err)
	}
	latest := strings.SplitN(inv.Link, "#t=", 2)[1]

	// Older links are closed; the newest claims, for the re-enabled user.
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + first + `"}`, headers: same}), 410)
	rec := v.do(req{method: "POST", path: "/api/c11n/auth/claim", body: `{"t":"` + latest + `"}`, headers: same})
	wantStatus(t, rec, 200)
	me := decode(t, v.do(req{method: "GET", path: "/api/c11n/me", cookie: sessionCookie(t, rec).Value}))
	if me["role"] != "owner" {
		t.Errorf("me = %v", me)
	}

	for name, args := range map[string][3]string{
		"bad email":     {"not-an-email", "", ""},
		"bad role":      {"bob@example.com", "", "admin"},
		"name too long": {"bob@example.com", strings.Repeat("b", 81), ""},
	} {
		if _, err := v.h.InviteFromCLI(v.app, origin, args[0], args[1], args[2]); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	// A new user named by the operator.
	if inv, err := v.h.InviteFromCLI(v.app, origin, "cat@example.com", "  Cat   Ng ", ""); err != nil || inv.Name != "Cat Ng" {
		t.Errorf("named new user: %+v %v", inv, err)
	}
	if _, err := v.h.InviteFromCLI(v.app, "", "bob@example.com", "", ""); err == nil || !strings.Contains(err.Error(), "C11N_PUBLIC_URL") {
		t.Errorf("no public URL: err = %v", err)
	}
}

func TestBackupSettings(t *testing.T) {
	v := newEnv(t, map[string]string{
		"C11N_BACKUP_CRON": "0 3 * * *", "C11N_BACKUP_S3_BUCKET": "bkt", "C11N_BACKUP_S3_REGION": "eu",
		"C11N_BACKUP_S3_ENDPOINT":   "https://s3.example.test",
		"C11N_BACKUP_S3_ACCESS_KEY": "ak", "C11N_BACKUP_S3_SECRET": "sk", "C11N_BACKUP_KEEP": "7",
		"C11N_BACKUP_S3_FORCE_PATH_STYLE": "true",
	})
	v.h.applyBackupSettings(v.app)
	// Read back from the database, not the in-memory struct: a failed save
	// leaves the struct mutated.
	if err := v.app.ReloadSettings(); err != nil {
		t.Fatal(err)
	}
	b := v.app.Settings().Backups
	if b.Cron != "0 3 * * *" || b.CronMaxKeep != 7 || !b.S3.Enabled || b.S3.Bucket != "bkt" || !b.S3.ForcePathStyle || b.S3.Secret != "sk" {
		t.Errorf("backups = %+v", b)
	}

	// Empty cron leaves an operator's admin-UI configuration alone.
	w := newEnv(t, nil)
	w.app.Settings().Backups.Cron = "1 2 * * *"
	w.h.applyBackupSettings(w.app)
	if w.app.Settings().Backups.Cron != "1 2 * * *" {
		t.Error("an empty C11N_BACKUP_CRON must not touch the settings")
	}

	// A cron with no bucket enables nothing.
	x := newEnv(t, map[string]string{"C11N_BACKUP_CRON": "0 3 * * *"})
	x.h.applyBackupSettings(x.app)
	if err := x.app.ReloadSettings(); err != nil {
		t.Fatal(err)
	}
	if x.app.Settings().Backups.Cron != "" || x.app.Settings().Backups.S3.Enabled {
		t.Error("backups without a bucket must stay off")
	}
}
