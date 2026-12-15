package proxy

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"github.com/huffduff/c11n/internal/inject"
)

// TestOverlayDevMode: with OverlayDev set, /__c11n/ (and only the overlay's
// part of it) goes to the vite dev server, still behind the gate and without
// the session cookie, and proxied HTML loads the overlay as modules.
func TestOverlayDevMode(t *testing.T) {
	var (
		mu     sync.Mutex
		paths  []string
		cookie string
		host   string
	)
	dev := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.RequestURI())
		cookie = r.Header.Get("Cookie")
		host = r.Host
		mu.Unlock()
		w.Header().Set("Content-Type", "text/javascript")
		_, _ = io.WriteString(w, "/* vite */")
	}))
	defer dev.Close()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html><head></head><body>x</body></html>")
	}))
	defer app.Close()

	devURL, _ := url.Parse(dev.URL)
	appURL, _ := url.Parse(app.URL)
	pb := &routesPB{}
	h, err := New(Options{
		PocketBase: pb,
		Upstream:   appURL,
		Overlay:    fstest.MapFS{"overlay.js": {Data: []byte("/* embedded */")}},
		Signin:     fstest.MapFS{"index.html": {Data: []byte("<html>sign in</html>")}},
		OverlayDev: devURL,
	})
	if err != nil {
		t.Fatal(err)
	}

	rec := do(h, http.MethodGet, "/__c11n/src/main.ts?t=1", map[string]string{"Cookie": "c11n_session=secret; app=1"})
	if rec.Code != http.StatusOK || rec.Body.String() != "/* vite */" {
		t.Fatalf("dev module = %d %q", rec.Code, rec.Body.String())
	}
	mu.Lock()
	if len(paths) != 1 || paths[0] != "/__c11n/src/main.ts?t=1" {
		t.Errorf("dev server saw %v, want the unchanged path", paths)
	}
	if strings.Contains(cookie, "c11n_session") || cookie != "app=1" {
		t.Errorf("dev server Cookie = %q, the session must be stripped", cookie)
	}
	if host != devURL.Host {
		t.Errorf("dev server Host = %q, want %q (vite's allowedHosts)", host, devURL.Host)
	}
	paths = nil
	mu.Unlock()

	// The PocketBase and sign-in prefixes never reach the dev server.
	for _, target := range []string{"/__c11n/pb/api/health", "/__c11n/auth/"} {
		do(h, http.MethodGet, target, nil)
	}
	mu.Lock()
	if len(paths) != 0 {
		t.Errorf("dev server saw %v", paths)
	}
	mu.Unlock()

	// The gate still applies.
	pb.sessionStatus = http.StatusUnauthorized
	if rec := do(h, http.MethodGet, "/__c11n/@vite/client", nil); rec.Code != http.StatusUnauthorized {
		t.Errorf("ungated dev request = %d, want 401", rec.Code)
	}
	pb.sessionStatus = 0

	srv := httptest.NewServer(h)
	defer srv.Close()
	res := get(t, srv.Client(), srv.URL+"/", nil)
	body, _ := io.ReadAll(res.Body)
	if want := "<html><head>" + inject.DevScript + "</head><body>x</body></html>"; string(body) != want {
		t.Errorf("injected = %q, want %q", body, want)
	}
}

func TestOverlayDevUnreachable(t *testing.T) {
	devURL, _ := url.Parse("http://127.0.0.1:1")
	up, _ := url.Parse("http://upstream.invalid")
	h, err := New(Options{PocketBase: &routesPB{}, Upstream: up, Overlay: fstest.MapFS{}, Signin: fstest.MapFS{}, OverlayDev: devURL})
	if err != nil {
		t.Fatal(err)
	}
	rec := do(h, http.MethodGet, "/__c11n/src/main.ts", nil)
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "npm run dev -w packages/overlay") {
		t.Errorf("unreachable dev server = %d %q", rec.Code, rec.Body.String())
	}
}
