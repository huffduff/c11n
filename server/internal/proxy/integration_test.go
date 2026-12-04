package proxy

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/plugins/jsvm"
)

// The integration test boots a real embedded PocketBase with the REPO's JS
// hooks and migrations. That is the point: the gate, the token block and the
// allow-list are exercised against the actual /api/c11n/session hook, not a
// stub.
// repoPath resolves a path relative to the repository root. It is derived from
// this file's location (server/internal/proxy/integration_test.go), not from a
// hard-coded ../../../deploy: the latter breaks in a worktree or when the test
// is copied. Walking up to the directory that holds go.mod and taking its
// parent keeps copies working too.
func repoPath(parts ...string) string {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return filepath.Join(parts...)
	}
	dir := filepath.Dir(file)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			// dir is the server module root; the repo root is its parent.
			return filepath.Join(append([]string{filepath.Dir(dir)}, parts...)...)
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return filepath.Join(parts...)
		}
		dir = parent
	}
}

func startRepoPocketBase(t *testing.T) (*pocketbase.PocketBase, http.Handler) {
	t.Helper()

	dataDir := t.TempDir()
	hooksDir := repoPath("deploy", "pocketbase", "pb_hooks")
	migrationsDir := repoPath("deploy", "pocketbase", "pb_migrations")
	for _, dir := range []string{hooksDir, migrationsDir} {
		if info, err := os.Stat(dir); err != nil || !info.IsDir() {
			t.Fatalf("repo asset %s: %v", dir, err)
		}
	}

	app := pocketbase.NewWithConfig(pocketbase.Config{DefaultDataDir: dataDir})
	app.RootCmd.SetArgs([]string{
		"serve",
		"--http", "127.0.0.1:0",
		"--dir", dataDir,
	})
	jsvm.MustRegister(app, jsvm.Config{
		HooksDir:      hooksDir,
		MigrationsDir: migrationsDir,
		HooksWatch:    false,
	})

	type started struct {
		handler http.Handler
		server  *http.Server
	}
	ready := make(chan started, 1)
	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		if err := se.Next(); err != nil {
			return err
		}
		ready <- started{handler: se.Server.Handler, server: se.Server}
		return nil
	})

	done := make(chan error, 1)
	go func() { done <- app.Start() }()

	var st started
	select {
	case st = <-ready:
	case err := <-done:
		t.Fatalf("PocketBase exited during start-up: %v", err)
	case <-time.After(60 * time.Second):
		t.Fatal("timed out waiting for PocketBase to serve")
	}

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = st.server.Shutdown(ctx)
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("PocketBase shutdown: %v", err)
			}
		case <-time.After(15 * time.Second):
			t.Error("PocketBase did not stop")
		}
	})
	return app, st.handler
}

func newRepoProxy(t *testing.T, app *pocketbase.PocketBase, pb http.Handler, upstream string) http.Handler {
	t.Helper()
	target, err := url.Parse(upstream)
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(Options{
		PocketBase: pb,
		Upstream:   target,
		OverlayDir: t.TempDir(),
		SigninDir:  t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestIntegrationWithRepoHooks(t *testing.T) {
	app, pb := startRepoPocketBase(t)

	// A real users record, so the session hook can resolve a live token.
	collection, err := app.FindCollectionByNameOrId("users")
	if err != nil {
		t.Fatal(err)
	}
	user := core.NewRecord(collection)
	user.Set("email", "integration@example.test")
	user.Set("name", "Integration User")
	user.Set("role", "client")
	user.SetPassword("integration-password-123")
	if err := app.Save(user); err != nil {
		t.Fatalf("save user: %v", err)
	}
	// CreateUser may leave the token unusable until verified only for password
	// login; the session hook verifies the auth token itself.
	token, err := user.NewAuthToken()
	if err != nil {
		t.Fatalf("mint token: %v", err)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html><head></head><body>reviewed site</body></html>")
	}))
	defer upstream.Close()

	h := newRepoProxy(t, app, pb, upstream.URL)

	// 1. Anonymous HTML navigation: the real hook's 302 to sign-in.
	rec := do(h, http.MethodGet, "/pricing?utm=1", map[string]string{"Accept": "text/html,application/xhtml+xml"})
	if rec.Code != http.StatusFound {
		t.Fatalf("anon html = %d %s", rec.Code, rec.Body.String())
	}
	loc := rec.Header().Get("Location")
	if !strings.HasPrefix(loc, "/__c11n/auth/?reason=expired&next=") {
		t.Errorf("Location = %q", loc)
	}
	if !strings.Contains(loc, "%2Fpricing%3Futm%3D1") {
		t.Errorf("Location lost the original URI: %q", loc)
	}

	// 2. Anonymous non-HTML: the real hook's JSON 401.
	rec = do(h, http.MethodGet, "/__c11n/pb/api/health", map[string]string{"Accept": "*/*"})
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("anon api = %d %s", rec.Code, rec.Body.String())
	}

	// 3. A live session: HTML is proxied, injected, and carries the identity.
	rec = do(h, http.MethodGet, "/", map[string]string{"Accept": "text/html", "Cookie": "c11n_session=" + token})
	if rec.Code != http.StatusOK {
		t.Fatalf("authed html = %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), injectScript) {
		t.Errorf("overlay not injected: %q", rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "private, no-store" {
		t.Errorf("Cache-Control = %q", rec.Header().Get("Cache-Control"))
	}

	// 4. The allow-listed /api/c11n/me through the proxy uses the cookie as
	// Authorization and answers for the real user.
	rec = do(h, http.MethodGet, "/__c11n/pb/api/c11n/me", map[string]string{"Cookie": "c11n_session=" + token})
	if rec.Code != http.StatusOK {
		t.Fatalf("me = %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), user.Id) {
		t.Errorf("me body = %q", rec.Body.String())
	}

	// 5. Token minting is 403 even with a valid session.
	rec = do(h, http.MethodPost, "/__c11n/pb/api/collections/users/auth-refresh", map[string]string{"Cookie": "c11n_session=" + token})
	if rec.Code != http.StatusForbidden {
		t.Errorf("auth-refresh = %d", rec.Code)
	}

	// 6. Not on the allow-list: 404, not PocketBase's own answer.
	rec = do(h, http.MethodGet, "/__c11n/pb/api/settings", map[string]string{"Cookie": "c11n_session=" + token})
	if rec.Code != http.StatusNotFound {
		t.Errorf("settings = %d", rec.Code)
	}

	// 7. Admin UI is 404 before the gate, even with a session.
	rec = do(h, http.MethodGet, "/__c11n/pb/_/", map[string]string{"Cookie": "c11n_session=" + token, "Accept": "text/html"})
	if rec.Code != http.StatusNotFound {
		t.Errorf("admin ui = %d", rec.Code)
	}

	// 8. The public claim route is rewritten onto the real JS hook (a bad body
	// must be the hook's validation error, never a 404 from the route table).
	req := httptest.NewRequest(http.MethodPost, "/__c11n/auth/claim", strings.NewReader(`{"token":"not-a-token"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	rec = rr
	if rec.Code == http.StatusNotFound {
		t.Fatalf("claim reached no hook: %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "message") {
		t.Errorf("claim body = %q", rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "private, no-store" {
		t.Errorf("claim Cache-Control = %q", rec.Header().Get("Cache-Control"))
	}
}
