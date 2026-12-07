// Package staticfs serves an fs.FS under a URL prefix without directory
// listings and without dotfiles, matching Caddy's `file_server` with the
// defaults this project relied on (index.html, no browse, no .hidden files).
//
// The c11n binary serves embedded assets, which cannot contain symlinks, so
// there is no symlink containment here: an fs.FS cannot be escaped through
// path syntax (fs.ValidPath refuses "..", and the URL path is cleaned first).
package staticfs

import (
	"bytes"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// Handler serves files from an fs.FS. The prefix is stripped by ServeAt.
type Handler struct {
	fsys fs.FS
}

// New returns a handler for fsys, whose root is the URL prefix's target.
func New(fsys fs.FS) *Handler {
	return &Handler{fsys: fsys}
}

// ServeAt serves r for the URL prefix `prefix`. /prefix/ maps to index.html
// (never a listing).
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
		clean = "/index.html"
	}
	if hasDotSegment(clean) {
		// .env, .git, and anything else hidden is never public.
		http.NotFound(w, r)
		return
	}

	name := strings.TrimPrefix(clean, "/")
	info, err := fs.Stat(h.fsys, name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if info.IsDir() {
		// Directories are only ever served through their index.html; no
		// generated listing.
		name = path.Join(name, "index.html")
		info, err = fs.Stat(h.fsys, name)
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
	}

	f, err := h.fsys.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	// Embedded files are seekable; fall back to buffering for any fs.FS whose
	// files are not (ServeContent needs Range support to be correct).
	rs, ok := f.(io.ReadSeeker)
	if !ok {
		data, err := io.ReadAll(f)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		rs = bytes.NewReader(data)
	}
	http.ServeContent(w, r, info.Name(), info.ModTime(), rs)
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
