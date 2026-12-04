package proxy

import (
	"bufio"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// routesPB is a stand-in PocketBase handler: the session route can answer
// 200/302/401, every other route echoes what it saw so the route table's
// rewriting and header policy can be asserted.
type routesPB struct {
	sessionStatus  int
	sessionHeaders map[string]string
	sessionBody    string

	calls      int
	lastPath   string
	lastAuth   string
	lastCookie string
	lastMethod string
	lastHeader http.Header
	sessionHdr http.Header
}

func (p *routesPB) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.calls++
	p.lastPath = r.URL.Path
	p.lastAuth = r.Header.Get("Authorization")
	p.lastCookie = r.Header.Get("Cookie")
	p.lastMethod = r.Method
	p.lastHeader = r.Header.Clone()

	if r.URL.Path == "/api/c11n/session" {
		p.sessionHdr = r.Header.Clone()
		for k, v := range p.sessionHeaders {
			w.Header().Set(k, v)
		}
		status := p.sessionStatus
		if status == 0 {
			status = http.StatusOK
			w.Header().Set("X-C11n-User", "user_1")
			w.Header().Set("X-C11n-Role", "client")
		}
		w.WriteHeader(status)
		if p.sessionBody != "" {
			_, _ = w.Write([]byte(p.sessionBody))
		}
		return
	}
	// Deliberately cacheable: the proxy must override it under /__c11n/pb/.
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(`{"path":"` + r.URL.Path + `","method":"` + r.Method + `"}`))
}

func newRoutes(t *testing.T, pb http.Handler) (*Handler, http.Handler) {
	t.Helper()
	overlayDir := t.TempDir()
	signinDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(overlayDir, "overlay.js"), []byte("/* overlay */"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(signinDir, "index.html"), []byte("<html>sign in</html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(signinDir, "signin.css"), []byte("body{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(signinDir, ".env"), []byte("SECRET=1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(signinDir, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	up, err := url.Parse("http://upstream.invalid")
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(Options{PocketBase: pb, Upstream: up, OverlayDir: overlayDir, SigninDir: signinDir})
	if err != nil {
		t.Fatal(err)
	}
	return h, http.Handler(h)
}

func do(h http.Handler, method, target string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	req.Host = "review.test"
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestAdminUINeverReachable(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	for _, target := range []string{"/__c11n/pb/_", "/__c11n/pb/_/", "/__c11n/pb/_/index.html"} {
		for _, headers := range []map[string]string{
			{"Accept": "text/html"},
			{"Accept": "text/html", "Cookie": "c11n_session=x"},
		} {
			rec := do(h, http.MethodGet, target, headers)
			if rec.Code != http.StatusNotFound {
				t.Errorf("%s (%v) = %d, want 404", target, headers, rec.Code)
			}
		}
	}
	if pb.calls != 0 {
		t.Errorf("PocketBase saw %d admin requests", pb.calls)
	}
}

func TestGateBlocksEveryNonPublicRoute(t *testing.T) {
	pb := &routesPB{sessionStatus: http.StatusUnauthorized, sessionHeaders: map[string]string{"Content-Type": "application/json"}, sessionBody: `{"message":"no session"}`}
	h, _ := newRoutes(t, pb)
	for _, target := range []string{"/", "/__c11n/overlay.js", "/__c11n/pb/api/health", "/__c11n/auth"} {
		rec := do(h, http.MethodGet, target, map[string]string{"Accept": "*/*"})
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s = %d, want 401", target, rec.Code)
		}
		if rec.Header().Get("Content-Type") != "application/json" {
			t.Errorf("%s Content-Type = %q", target, rec.Header().Get("Content-Type"))
		}
	}
	if pb.calls != 4 {
		t.Errorf("gate calls = %d, want 4 (no route may serve before it)", pb.calls)
	}
}

func TestGateRedirectIsRelayed(t *testing.T) {
	pb := &routesPB{
		sessionStatus:  http.StatusFound,
		sessionHeaders: map[string]string{"Location": "/__c11n/auth/?reason=expired&next=%2Fpricing", "Cache-Control": "private, no-store"},
	}
	h, _ := newRoutes(t, pb)
	rec := do(h, http.MethodGet, "/pricing?utm=1", map[string]string{"Accept": "text/html"})
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/__c11n/auth/?reason=expired&next=%2Fpricing" {
		t.Fatalf("got %d %q", rec.Code, rec.Header().Get("Location"))
	}
	if rec.Body.Len() != 0 {
		t.Errorf("relay body = %q", rec.Body.String())
	}
}

func TestMagicLinkNeverReachesPocketBase(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	rec := do(h, http.MethodGet, "/__c11n/auth/magic?t=secret-token", nil)
	if rec.Code != http.StatusFound {
		t.Fatalf("status = %d", rec.Code)
	}
	if got := rec.Header().Get("Location"); got != "/__c11n/auth/?reason=legacy" {
		t.Errorf("Location = %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
	if pb.calls != 0 {
		t.Errorf("PocketBase saw %d requests", pb.calls)
	}
}

func TestIdentityRoutesRewriteToHooks(t *testing.T) {
	for _, tc := range []struct{ public, internal, method string }{
		{"/__c11n/auth/claim", "/api/c11n/auth/claim", http.MethodPost},
		{"/__c11n/auth/logout", "/api/c11n/auth/logout", http.MethodPost},
		{"/__c11n/auth/renew", "/api/c11n/auth/renew", http.MethodPost},
	} {
		t.Run(tc.public, func(t *testing.T) {
			pb := &routesPB{}
			h, _ := newRoutes(t, pb)
			rec := do(h, tc.method, tc.public, map[string]string{"Content-Type": "application/json", "Cookie": "c11n_session=x"})
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d", rec.Code)
			}
			if pb.lastPath != tc.internal {
				t.Errorf("PocketBase path = %q, want %q", pb.lastPath, tc.internal)
			}
			if pb.lastMethod != tc.method {
				t.Errorf("method = %q", pb.lastMethod)
			}
			if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
				t.Errorf("Cache-Control = %q (must override PocketBase's)", got)
			}
		})
	}
}

func TestIdentityRoutesAreNotGated(t *testing.T) {
	pb := &routesPB{sessionStatus: http.StatusUnauthorized}
	h, _ := newRoutes(t, pb)
	do(h, http.MethodPost, "/__c11n/auth/claim", nil)
	// Only the hook call, never a session probe.
	if pb.calls != 1 || pb.lastPath != "/api/c11n/auth/claim" {
		t.Fatalf("calls=%d last=%q", pb.calls, pb.lastPath)
	}
}

func TestSigninStatic(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)

	rec := do(h, http.MethodGet, "/__c11n/auth/", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "sign in") {
		t.Fatalf("index: %d %q", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("index Cache-Control = %q", got)
	}

	rec = do(h, http.MethodGet, "/__c11n/auth/signin.css", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "body{}" {
		t.Fatalf("css: %d %q", rec.Code, rec.Body.String())
	}

	rec = do(h, http.MethodGet, "/__c11n/auth/.env", nil)
	if rec.Code != http.StatusNotFound {
		t.Errorf("dotfile = %d, want 404", rec.Code)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("404 Cache-Control = %q", got)
	}

	rec = do(h, http.MethodGet, "/__c11n/auth/sub/", nil)
	if rec.Code != http.StatusNotFound {
		t.Errorf("directory listing = %d, want 404", rec.Code)
	}
}

func TestOverlayStatic(t *testing.T) {
	h, _ := newRoutes(t, &routesPB{})
	rec := do(h, http.MethodGet, "/__c11n/overlay.js", nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "/* overlay */" {
		t.Fatalf("overlay = %d %q", rec.Code, rec.Body.String())
	}
	rec = do(h, http.MethodGet, "/__c11n/", nil)
	if rec.Code != http.StatusNotFound {
		t.Errorf("overlay listing = %d, want 404", rec.Code)
	}
}

func TestTokenMintingRoutesAreForbidden(t *testing.T) {
	for _, path := range []string{
		"/__c11n/pb/api/collections/users/auth-refresh",
		"/__c11n/pb/api/collections/users/auth-with-password",
		"/__c11n/pb/api/collections/users/auth-with-otp",
		"/__c11n/pb/api/collections/users/request-otp",
		"/__c11n/pb/api/collections/users/request-password-reset",
		"/__c11n/pb/api/collections/users/confirm-password-reset",
		"/__c11n/pb/api/collections/users/request-email-change",
		"/__c11n/pb/api/collections/users/confirm-email-change",
		"/__c11n/pb/api/collections/users/impersonate/abc",
		"/__c11n/pb/api/collections/users/auth-with-oauth2",
		"/__c11n/pb/api/collections/users/auth-methods",
		"/__c11n/pb/api/collections/users/request-verification",
		"/__c11n/pb/api/collections/users/auth-refresh/",
	} {
		pb := &routesPB{}
		h, _ := newRoutes(t, pb)
		rec := do(h, http.MethodPost, path, map[string]string{"Cookie": "c11n_session=live", "Authorization": "Bearer forged"})
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s = %d, want 403", path, rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
			t.Errorf("%s Cache-Control = %q", path, got)
		}
		// Exactly one call: the gate. The forbidden route never reached PB.
		if pb.calls != 1 {
			t.Errorf("%s: PocketBase calls = %d", path, pb.calls)
		}
	}
}

func TestAllowList(t *testing.T) {
	allowed := []struct{ method, path string }{
		{"GET", "/api/health"},
		{"GET", "/api/realtime"},
		// The SDK POSTs the subscription list after PB_CONNECT; without it
		// the stream connects but no collection event is ever delivered.
		{"POST", "/api/realtime"},
		{"GET", "/api/c11n/me"},
		{"POST", "/api/c11n/invite"},
		{"GET", "/api/c11n/members"},
		{"POST", "/api/c11n/members/user123/revoke"},
		{"POST", "/api/c11n/errors"},
		{"GET", "/api/c11n/session"},
		{"GET", "/api/collections/projects/records"},
		{"GET", "/api/collections/comments/records"},
		{"POST", "/api/collections/comments/records"},
		{"PATCH", "/api/collections/comments/records/abc123"},
		{"DELETE", "/api/collections/comments/records/abc123"},
		{"GET", "/api/collections/replies/records"},
		{"POST", "/api/collections/replies/records"},
		{"PATCH", "/api/collections/replies/records/abc123"},
		{"DELETE", "/api/collections/replies/records/abc123"},
		{"POST", "/api/collections/users/records"},
		{"PATCH", "/api/collections/users/records/abc123"},
	}
	for _, tc := range allowed {
		if !Allowed(tc.method, tc.path) {
			t.Errorf("%s %s should be allowed", tc.method, tc.path)
		}
	}

	denied := []struct{ method, path string }{
		{"GET", "/api/collections/_superusers/records"},
		{"GET", "/api/settings"},
		{"GET", "/api/backups"},
		{"GET", "/_"},
		{"GET", "/api/collections/comments/records/abc123/extra"},
		{"PUT", "/api/collections/comments/records/abc123"}, // method is part of the entry
		{"DELETE", "/api/collections/comments/records"},     // no id
		{"GET", "/api/collections"},
	}
	for _, tc := range denied {
		if Allowed(tc.method, tc.path) {
			t.Errorf("%s %s should not be allowed", tc.method, tc.path)
		}
	}
}

func TestUnknownPocketBaseRouteIs404(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	rec := do(h, http.MethodGet, "/__c11n/pb/api/settings", map[string]string{"Cookie": "c11n_session=x"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d", rec.Code)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
	if pb.calls != 1 {
		t.Errorf("PocketBase calls = %d, only the gate should have run", pb.calls)
	}
}

func TestPocketBaseAuthorizationFromFirstSessionCookie(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	rec := do(h, http.MethodGet, "/__c11n/pb/api/c11n/me", map[string]string{
		"Cookie":        "a=1; c11n_session=first; c11n_session=second",
		"Authorization": "Bearer forged-superuser",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if pb.lastAuth != "first" {
		t.Errorf("Authorization = %q, want the first c11n_session", pb.lastAuth)
	}
	if pb.lastPath != "/api/c11n/me" {
		t.Errorf("path = %q", pb.lastPath)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("Cache-Control = %q, must override PocketBase's public value", got)
	}
}

func TestPocketBaseNoCookieNoAuthorization(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	do(h, http.MethodGet, "/__c11n/pb/api/c11n/me", map[string]string{"Authorization": "Bearer forged"})
	if pb.lastAuth != "" {
		t.Errorf("Authorization = %q, want absent", pb.lastAuth)
	}
}

func TestPocketBaseMethodsAreEnforced(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	rec := do(h, http.MethodPut, "/__c11n/pb/api/collections/comments/records/abc123", map[string]string{"Cookie": "c11n_session=x"})
	if rec.Code != http.StatusNotFound {
		t.Errorf("PUT = %d, want 404", rec.Code)
	}
	rec = do(h, http.MethodDelete, "/__c11n/pb/api/collections/comments/records/abc123", map[string]string{"Cookie": "c11n_session=x"})
	if rec.Code != http.StatusOK {
		t.Errorf("DELETE = %d, want 200", rec.Code)
	}
}

func TestPocketBaseSSEStreams(t *testing.T) {
	release := make(chan struct{})
	flushed := make(chan struct{})
	pb := handlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/c11n/session" {
			w.Header().Set("X-C11n-User", "user_1")
			w.Header().Set("X-C11n-Role", "client")
			w.WriteHeader(http.StatusOK)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: one\n\n"))
		w.(http.Flusher).Flush()
		close(flushed)
		<-release
		_, _ = w.Write([]byte("data: two\n\n"))
	})
	h, _ := newRoutes(t, pb)
	srv := httptest.NewServer(h)
	defer srv.Close()
	// Release the parked handler on any exit path, including a t.Fatal from
	// readLine: srv.Close blocks until the handler returns, and a failing
	// test must not turn into a 10-minute timeout panic. Defers run LIFO, so
	// this (registered after Close) runs first.
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/__c11n/pb/api/realtime", nil)
	req.Header.Set("Cookie", "c11n_session=live")
	res, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	reader := bufio.NewReader(res.Body)

	readLine := func(what string) string {
		t.Helper()
		done := make(chan struct{})
		var line string
		var readErr error
		go func() {
			line, readErr = reader.ReadString('\n')
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			// A buffering regression does not error: it simply never
			// arrives. Fail instead of hanging until the test timeout.
			t.Fatalf("%s: no SSE event within 5s (route or Cache-Control wrapper buffered)", what)
		}
		if readErr != nil {
			t.Fatalf("%s: %v", what, readErr)
		}
		return line
	}

	if line := readLine("first event"); line != "data: one\n" {
		t.Fatalf("first line = %q", line)
	}
	select {
	case <-flushed:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream handler never flushed its first event")
	}
	// Still blocked on release: the client got the event while the handler
	// was open, so the route and its wrapper did not buffer.
	close(release)
	if line := readLine("event separator"); line != "\n" {
		t.Fatalf("separator = %q", line)
	}
	if line := readLine("second event"); line != "data: two\n" {
		t.Fatalf("second line = %q", line)
	}
}

func TestOverlayResponseBody(t *testing.T) {
	h, _ := newRoutes(t, &routesPB{})
	rec := do(h, http.MethodHead, "/__c11n/overlay.js", nil)
	if rec.Code != http.StatusOK {
		t.Errorf("HEAD = %d", rec.Code)
	}
	if rec.Body.Len() != 0 {
		t.Errorf("HEAD body = %q", rec.Body.String())
	}
}

// TestEdgeSanitizesForwardedHeaders drops everything a client claims about its
// transport: the hooks read X-Forwarded-Proto and must see this listener's own
// view (plain http), exactly as Caddy overwrote it (trust nothing by default).
// C11N_PUBLIC_URL stays the authoritative origin for the same-origin hooks.
func TestEdgeSanitizesForwardedHeaders(t *testing.T) {
	spoofed := map[string]string{
		"X-Forwarded-Proto": "https",
		"X-Forwarded-For":   "203.0.113.9",
		"X-Forwarded-Host":  "evil.example",
		"Forwarded":         "for=203.0.113.9;proto=https",
	}
	for _, target := range []string{"/__c11n/pb/api/c11n/me", "/__c11n/auth/claim", "/"} {
		t.Run(target, func(t *testing.T) {
			pb := &routesPB{}
			h, _ := newRoutes(t, pb)
			req := httptest.NewRequest(http.MethodGet, target, nil)
			req.Host = "review.test"
			req.RemoteAddr = "192.0.2.1:1234"
			for k, v := range spoofed {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			// The gate's own /api/c11n/session probe.
			if pb.sessionHdr != nil {
				assertForwarded(t, "gate", pb.sessionHdr)
				if got := pb.sessionHdr.Get("X-Forwarded-Method"); got != http.MethodGet {
					t.Errorf("gate X-Forwarded-Method = %q", got)
				}
				if got := pb.sessionHdr.Get("X-Forwarded-Uri"); got != target {
					t.Errorf("gate X-Forwarded-Uri = %q, want %q", got, target)
				}
			}
			// The in-process PocketBase route, when this target reached it.
			if pb.lastHeader != nil && pb.lastPath != "/api/c11n/session" {
				assertForwarded(t, "PocketBase", pb.lastHeader)
			}
		})
	}
}

func assertForwarded(t *testing.T, who string, h http.Header) {
	t.Helper()
	if got := h.Get("X-Forwarded-Proto"); got != "http" {
		t.Errorf("%s X-Forwarded-Proto = %q, want http (client value must not be trusted)", who, got)
	}
	if got := h.Get("X-Forwarded-For"); got != "192.0.2.1" {
		t.Errorf("%s X-Forwarded-For = %q, want the direct peer", who, got)
	}
	if got := h.Get("X-Forwarded-Host"); got != "review.test" {
		t.Errorf("%s X-Forwarded-Host = %q", who, got)
	}
	if got := h.Get("Forwarded"); got != "" {
		t.Errorf("%s Forwarded = %q, want the client value dropped", who, got)
	}
}

// TestPocketBaseAuthorizationAcrossCookieLines: net/http allows several Cookie
// header lines; the first c11n_session across them (in wire order) is the one
// Go's r.Cookie would pick.
func TestPocketBaseAuthorizationAcrossCookieLines(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	req := httptest.NewRequest(http.MethodGet, "/__c11n/pb/api/c11n/me", nil)
	req.Host = "review.test"
	req.Header["Cookie"] = []string{"a=1", "b=2; c11n_session=first-line", "c11n_session=second"}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if pb.lastAuth != "first-line" {
		t.Errorf("Authorization = %q, want the first c11n_session across lines", pb.lastAuth)
	}
}

func TestErrorBodiesAreEmptyLikeCaddyRespond(t *testing.T) {
	pb := &routesPB{}
	h, _ := newRoutes(t, pb)
	for _, tc := range []struct {
		name, target string
		want         int
	}{
		{"token minting", "/__c11n/pb/api/collections/users/auth-refresh", http.StatusForbidden},
		{"admin ui", "/__c11n/pb/_/", http.StatusNotFound},
		{"unlisted", "/__c11n/pb/api/settings", http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := do(h, http.MethodGet, tc.target, map[string]string{"Cookie": "c11n_session=x"})
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d", rec.Code, tc.want)
			}
			if rec.Body.Len() != 0 {
				t.Errorf("body = %q, want empty (Caddy respond)", rec.Body.String())
			}
		})
	}
}
