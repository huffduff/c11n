package staticfs

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newHandler(t *testing.T) (*Handler, string) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "nested", "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"index.html":            "<html>root</html>",
		"app.js":                "console.log(1)",
		"nested/index.html":     "nested index",
		"nested/dir/index.html": "deep index",
		"nested/file.txt":       "text",
		".env":                  "SECRET=1",
		"nested/.git/config":    "git",
	}
	for name, body := range files {
		full := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	return h, root
}

func serve(h *Handler, method, target string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	rec := httptest.NewRecorder()
	h.ServeAt(rec, req, "/p")
	return rec
}

func TestServesFiles(t *testing.T) {
	h, _ := newHandler(t)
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
	h, _ := newHandler(t)
	for _, target := range []string{"/p/empty", "/p/empty/"} {
		if rec := serve(h, http.MethodGet, target); rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d, want 404", target, rec.Code)
		}
	}
}

func TestDotfilesAndDotDirectories(t *testing.T) {
	h, _ := newHandler(t)
	for _, target := range []string{"/p/.env", "/p/nested/.git/config", "/p/nested/.git/"} {
		if rec := serve(h, http.MethodGet, target); rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d, want 404", target, rec.Code)
		}
	}
}

func TestTraversalCannotEscapeRoot(t *testing.T) {
	h, root := newHandler(t)
	parent := filepath.Dir(root)
	if err := os.WriteFile(filepath.Join(parent, "outside-secret"), []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"/p/../outside-secret", "/p/nested/../../outside-secret", "/p/%2e%2e/outside-secret"} {
		rec := serve(h, http.MethodGet, target)
		if rec.Code == http.StatusOK {
			t.Errorf("%s served %q", target, rec.Body.String())
		}
	}
}

func TestMethods(t *testing.T) {
	h, _ := newHandler(t)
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
	h, _ := newHandler(t)
	rec := serve(h, http.MethodGet, "/p/app.js")
	if got := rec.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Errorf("Content-Type = %q", got)
	}
}

func TestSymlinkEscapingRootIs404(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "passwd.txt")
	if err := os.WriteFile(outside, []byte("root:x:0:0"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "passwd.txt")); err != nil {
		t.Skipf("symlinks unsupported: %v", err)
	}
	// A symlinked directory escaping the root too.
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideDir, "secret"), []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(root, "dir")); err != nil {
		t.Fatal(err)
	}
	h, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"/p/passwd.txt", "/p/dir/secret", "/p/dir/"} {
		rec := serve(h, http.MethodGet, target)
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d %q, want 404", target, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "root:") || strings.Contains(rec.Body.String(), "nope") {
			t.Errorf("%s leaked outside content: %q", target, rec.Body.String())
		}
	}
}

func TestSymlinkToDotfileIs404(t *testing.T) {
	h, root := newHandler(t)
	if err := os.Symlink(filepath.Join(root, ".env"), filepath.Join(root, "public.txt")); err != nil {
		t.Skipf("symlinks unsupported: %v", err)
	}
	// A directory symlink whose resolved path crosses a dot directory.
	if err := os.Symlink(filepath.Join(root, "nested", ".git"), filepath.Join(root, "gitdir")); err != nil {
		t.Skipf("symlinks unsupported: %v", err)
	}
	for _, target := range []string{"/p/public.txt", "/p/gitdir/config"} {
		rec := serve(h, http.MethodGet, target)
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d %q, want 404: the resolved path is a dotfile", target, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "SECRET") || strings.Contains(rec.Body.String(), "git") {
			t.Errorf("%s leaked dotfile content: %q", target, rec.Body.String())
		}
	}
}

func TestSymlinkInsideRootIsServed(t *testing.T) {
	h, root := newHandler(t)
	if err := os.Symlink(filepath.Join(root, "app.js"), filepath.Join(root, "alias.js")); err != nil {
		t.Skipf("symlinks unsupported: %v", err)
	}
	rec := serve(h, http.MethodGet, "/p/alias.js")
	if rec.Code != http.StatusOK || rec.Body.String() != "console.log(1)" {
		t.Fatalf("inside-root symlink = %d %q", rec.Code, rec.Body.String())
	}
}

func TestOutsidePrefix(t *testing.T) {
	h, _ := newHandler(t)
	rec := serve(h, http.MethodGet, "/other/app.js")
	if rec.Code != http.StatusNotFound {
		t.Errorf("outside prefix = %d", rec.Code)
	}
}
