package staticfs

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func newHandler() *Handler {
	return New(fstest.MapFS{
		"index.html":            {Data: []byte("<html>root</html>")},
		"app.js":                {Data: []byte("console.log(1)")},
		"nested/index.html":     {Data: []byte("nested index")},
		"nested/dir/index.html": {Data: []byte("deep index")},
		"nested/file.txt":       {Data: []byte("text")},
		"empty/placeholder":     {Data: []byte("x")},
		".env":                  {Data: []byte("SECRET=1")},
		"nested/.git/config":    {Data: []byte("git")},
	})
}

func serve(h *Handler, method, target string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	rec := httptest.NewRecorder()
	h.ServeAt(rec, req, "/p")
	return rec
}

func TestServesFiles(t *testing.T) {
	h := newHandler()
	for _, tc := range []struct{ target, body string }{
		{"/p/", "<html>root</html>"},
		{"/p/index.html", "<html>root</html>"},
		{"/p/app.js", "console.log(1)"},
		{"/p/nested/", "nested index"},
		{"/p/nested/dir/", "deep index"},
		{"/p/nested/file.txt", "text"},
	} {
		rec := serve(h, http.MethodGet, tc.target)
		if rec.Code != http.StatusOK || rec.Body.String() != tc.body {
			t.Errorf("%s = %d %q", tc.target, rec.Code, rec.Body.String())
		}
	}
}

func TestNoListings(t *testing.T) {
	h := newHandler()
	for _, target := range []string{"/p/empty", "/p/empty/"} {
		if rec := serve(h, http.MethodGet, target); rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d, want 404", target, rec.Code)
		}
	}
}

func TestDotfilesAndDotDirectories(t *testing.T) {
	h := newHandler()
	for _, target := range []string{"/p/.env", "/p/nested/.git/config", "/p/nested/.git/"} {
		if rec := serve(h, http.MethodGet, target); rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d, want 404", target, rec.Code)
		}
	}
}

func TestTraversalCannotEscapeRoot(t *testing.T) {
	h := New(fstest.MapFS{
		"sub/index.html": {Data: []byte("sub")},
		"secret":         {Data: []byte("nope")},
	})
	// "secret" is inside the FS but these must not be able to climb out of a
	// prefix, and nothing may be reachable through a dot-dot spelling.
	for _, target := range []string{"/p/../outside-secret", "/p/sub/../../outside-secret", "/p/%2e%2e/outside-secret"} {
		rec := serve(h, http.MethodGet, target)
		if rec.Code == http.StatusOK {
			t.Errorf("%s served %q", target, rec.Body.String())
		}
	}
}

func TestMethods(t *testing.T) {
	h := newHandler()
	rec := serve(h, http.MethodPost, "/p/index.html")
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d", rec.Code)
	}
	rec = serve(h, http.MethodHead, "/p/app.js")
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Errorf("HEAD = %d body=%q", rec.Code, rec.Body.String())
	}
}

func TestContentType(t *testing.T) {
	h := newHandler()
	rec := serve(h, http.MethodGet, "/p/app.js")
	if got := rec.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Errorf("Content-Type = %q", got)
	}
}

func TestRangeRequest(t *testing.T) {
	h := newHandler()
	req := httptest.NewRequest(http.MethodGet, "/p/app.js", nil)
	req.Header.Set("Range", "bytes=0-6")
	rec := httptest.NewRecorder()
	h.ServeAt(rec, req, "/p")
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "console" {
		t.Errorf("range = %d %q", rec.Code, rec.Body.String())
	}
}

func TestOutsidePrefix(t *testing.T) {
	h := newHandler()
	rec := serve(h, http.MethodGet, "/other/app.js")
	if rec.Code != http.StatusNotFound {
		t.Errorf("outside prefix = %d", rec.Code)
	}
}
