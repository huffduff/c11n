// Package staticfs serves a directory under a URL prefix without directory
// listings and without dotfiles, matching Caddy's `file_server` with the
// defaults this project relied on (index.html, no browse, no .hidden files).
package staticfs

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Handler serves files from Root. The prefix is stripped by ServeAt.
type Handler struct {
	root string // symlink-resolved at New
}

// New returns a handler for root, which must be an existing directory; the
// binary validates this at start-up, and a bad root here is a programming
// error. The root is resolved once, so a symlinked root still gives a stable
// containment prefix.
func New(root string) (*Handler, error) {
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, &os.PathError{Op: "open", Path: root, Err: os.ErrInvalid}
	}
	return &Handler{root: filepath.Clean(resolved)}, nil
}

// ServeAt serves r for the URL prefix `prefix`. /prefix and /prefix/ both map
// to index.html; a bare prefix is redirected to the slash form like
// Caddy's file_server does for a directory.
func (h *Handler) ServeAt(w http.ResponseWriter, r *http.Request, prefix string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	p := r.URL.Path
	if !strings.HasPrefix(p, prefix+"/") {
		http.NotFound(w, r)
		return
	}

	rel := strings.TrimPrefix(p, prefix)
	clean := path.Clean("/" + rel)
	if clean == "/" {
		// `/prefix/` itself: serve index.html (never a listing).
		clean = "/index.html"
	}
	if hasDotSegment(clean) {
		// .env, .git, and anything else hidden is never public.
		http.NotFound(w, r)
		return
	}

	full := filepath.Join(h.root, filepath.FromSlash(clean))
	info, err := os.Stat(full)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if info.IsDir() {
		// Directories are only ever served through their index.html; no
		// generated listing.
		full = filepath.Join(full, "index.html")
		info, err = os.Stat(full)
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
	}

	// Resolve symlinks and require the target to stay inside the served root:
	// /__c11n/passwd.txt -> /etc/passwd is not this server's to publish.
	real, err := filepath.EvalSymlinks(full)
	if err != nil || !containedIn(h.root, real) {
		http.NotFound(w, r)
		return
	}
	// The URL segments were checked above, but a symlink can resolve to a
	// dotfile or into a dot directory (public.txt -> .env, gitdir ->
	// nested/.git). Re-check what is actually served, relative to the root.
	rel, relErr := filepath.Rel(h.root, real)
	if relErr != nil || real == h.root || hasDotSegment(filepath.ToSlash(rel)) {
		http.NotFound(w, r)
		return
	}
	info, err = os.Stat(real)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}

	f, err := os.Open(real)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	http.ServeContent(w, r, info.Name(), info.ModTime(), f)
}

// containedIn reports whether target is root or lives under it. Both paths are
// already cleaned/resolved.
func containedIn(root, target string) bool {
	if target == root {
		return true
	}
	return strings.HasPrefix(target, root+string(filepath.Separator))
}

// hasDotSegment reports whether any "/"-separated segment starts with '.', so
// dotfiles and dot directories are never served.
func hasDotSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}
