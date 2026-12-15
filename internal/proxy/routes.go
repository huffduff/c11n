package proxy

import (
	"errors"
	"io/fs"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"

	"github.com/huffduff/c11n/internal/inject"
	"github.com/huffduff/c11n/internal/staticfs"
)

const (
	pbPrefix     = "/__c11n/pb"
	authPrefix   = "/__c11n/auth"
	overlayRoot  = "/__c11n/"
	magicPath    = "/__c11n/auth/magic"
	claimPath    = "/__c11n/auth/claim"
	logoutPath   = "/__c11n/auth/logout"
	renewPath    = "/__c11n/auth/renew"
	signinIndex  = "/__c11n/auth/"
	authInternal = "/api/c11n/auth/"
)

// Options are everything the public listener needs. PocketBase is the raw
// handler (the same one the admin listener serves).
type Options struct {
	PocketBase  http.Handler
	Upstream    *url.URL
	InsecureTLS bool
	// Overlay is the overlay bundle, served at /__c11n/. Signin is the public
	// sign-in page, served at /__c11n/auth/. Both are embedded in the binary.
	Overlay fs.FS
	Signin  fs.FS
	// OverlayDev, when set, is a vite dev server for packages/overlay
	// (`serve --overlay-dev`): /__c11n/ is proxied to it instead of serving
	// Overlay, and pages load the overlay as ES modules with HMR.
	OverlayDev *url.URL
}

// Handler is the public listener's route table. ServeHTTP reads top to bottom
// like deploy/Caddyfile did, and each route's policy is inline.
type Handler struct {
	pb       http.Handler
	gate     *Gate
	upstream *httputil.ReverseProxy
	overlay  http.Handler
	signin   *staticfs.Handler
}

// New builds the route table.
func New(opts Options) (*Handler, error) {
	if opts.Overlay == nil || opts.Signin == nil {
		return nil, errors.New("proxy: Overlay and Signin file systems are required")
	}
	script := inject.Script
	embedded := staticfs.New(opts.Overlay)
	var overlay http.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		embedded.ServeAt(w, r, "/__c11n")
	})
	if opts.OverlayDev != nil {
		script = inject.DevScript
		overlay = NewOverlayDev(opts.OverlayDev)
	}
	return &Handler{
		pb:       opts.PocketBase,
		gate:     NewGate(opts.PocketBase),
		upstream: NewUpstream(opts.Upstream, opts.InsecureTLS, script),
		overlay:  overlay,
		signin:   staticfs.New(opts.Signin),
	}, nil
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 0. One place at the edge decides what any X-Forwarded-* means; the
	// hooks and the in-process PocketBase routes then read a value no client
	// can forge. See sanitizeForwarded for why the scheme is the listener's.
	sanitizeForwarded(r)

	p := r.URL.Path

	// 1. PocketBase's admin UI: 404, never a redirect or a hint that a
	// PocketBase lives here. No session needed, because this must answer 404
	// as well to an anonymous visitor.
	if p == pbPrefix+"/_" || strings.HasPrefix(p, pbPrefix+"/_/") {
		emptyStatus(w, http.StatusNotFound)
		return
	}

	// 2. The session gate (ADR 0006): every route except the public identity
	// surface asks the in-process JS session hook first. 2xx continues with
	// X-C11n-User/X-C11n-Role copied from the answer; anything else is relayed
	// verbatim (the hook's 302 to sign-in, or its 401).
	if !strings.HasPrefix(p, authPrefix+"/") {
		if !h.gate.Check(w, r) {
			return
		}
	}

	// 3. The legacy magic link is a static 302 and NEVER reaches PocketBase:
	// its request logger would store the token in _logs (M-6).
	if p == magicPath {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Location", signinIndex+"?reason=legacy")
		w.WriteHeader(http.StatusFound)
		return
	}

	// 4. Token-in-body identity routes, rewritten onto the JS hook routes.
	// They sit outside the gate (a revoked session must get a JSON 401 here,
	// not a 302 to sign-in), and nothing they answer is cacheable.
	switch p {
	case claimPath, logoutPath, renewPath:
		target := authInternal + strings.TrimPrefix(p, authPrefix+"/")
		r2 := r.Clone(r.Context())
		u := *r.URL
		u.Path = target
		u.RawPath = ""
		r2.URL = &u
		r2.RequestURI = ""
		h.withCacheControl(w, func(w http.ResponseWriter) {
			h.pb.ServeHTTP(w, r2)
		})
		return
	}

	// 5. The static sign-in page (public). The sign-in page is public: nothing
	// private belongs there.
	if strings.HasPrefix(p, authPrefix+"/") {
		h.withCacheControl(w, func(w http.ResponseWriter) {
			h.signin.ServeAt(w, r, authPrefix)
		})
		return
	}

	// 6. PocketBase API + realtime under /__c11n/pb/.
	if strings.HasPrefix(p, pbPrefix+"/") {
		h.servePocketBase(w, r)
		return
	}

	// 7. The overlay bundle (or, in overlay dev mode, the vite dev server).
	if strings.HasPrefix(p, overlayRoot) {
		h.overlay.ServeHTTP(w, r)
		return
	}

	// 8. The site under review.
	h.upstream.ServeHTTP(w, r)
}

func (h *Handler) servePocketBase(w http.ResponseWriter, r *http.Request) {
	stripped := strings.TrimPrefix(r.URL.Path, pbPrefix)
	h.forceCacheControl(w)

	// I-1: token-minting routes answer 403 before PocketBase sees them.
	if IsTokenMinting(stripped) {
		emptyStatus(w, http.StatusForbidden)
		return
	}
	// D6: everything else not on the overlay's allow-list is simply absent.
	if !Allowed(r.Method, stripped) {
		emptyStatus(w, http.StatusNotFound)
		return
	}

	// Whatever the session cookie carries IS the Authorization for this
	// prefix; a client-sent header is always overwritten (never forwarded).
	r.Header.Del("Authorization")
	if cookie, err := r.Cookie("c11n_session"); err == nil {
		r.Header.Set("Authorization", cookie.Value)
	}

	h.withCacheControl(w, func(w http.ResponseWriter) {
		http.StripPrefix(pbPrefix, h.pb).ServeHTTP(w, r)
	})
}

// emptyStatus answers like Caddy's bare `respond 403` / `respond 404`: the
// status line and nosniff, no body, no Content-Type.
func emptyStatus(w http.ResponseWriter, status int) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
}

// forceCacheControl sets the header before the response starts and keeps any
// later handler from replacing it.
func (h *Handler) forceCacheControl(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "private, no-store")
}

func (h *Handler) withCacheControl(w http.ResponseWriter, serve func(http.ResponseWriter)) {
	serve(&cacheControlWriter{ResponseWriter: w, value: "private, no-store"})
}

// cacheControlWriter overrides Cache-Control on every response, including
// PocketBase's own.
type cacheControlWriter struct {
	http.ResponseWriter
	value string
	wrote bool
}

func (c *cacheControlWriter) WriteHeader(status int) {
	if !c.wrote {
		c.wrote = true
		c.Header().Set("Cache-Control", c.value)
	}
	c.ResponseWriter.WriteHeader(status)
}

func (c *cacheControlWriter) Write(p []byte) (int, error) {
	if !c.wrote {
		c.WriteHeader(http.StatusOK)
	}
	return c.ResponseWriter.Write(p)
}

func (c *cacheControlWriter) Flush() {
	if !c.wrote {
		c.WriteHeader(http.StatusOK)
	}
	if f, ok := c.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (c *cacheControlWriter) Unwrap() http.ResponseWriter { return c.ResponseWriter }
