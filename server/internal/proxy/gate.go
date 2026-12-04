package proxy

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
)

// Gate is D4: the JS session hook stays the single source of truth, and the Go
// proxy asks it in-process instead of Caddy's forward_auth asking PocketBase
// over the network. The request it builds is exactly what forward_auth sent:
// an internal GET /api/c11n/session with the original headers, no body, and the
// X-Forwarded-* headers the hook reads (notably X-Forwarded-Uri).
type Gate struct {
	pb http.Handler
}

// NewGate wraps PocketBase's handler. pb must route /api/c11n/session.
func NewGate(pb http.Handler) *Gate {
	return &Gate{pb: pb}
}

// Check runs the gate. It returns true when the request may continue; in that
// case any client-supplied X-C11n-* headers have been replaced by the gate's
// (copy_headers semantics: an absent response header stays absent).
//
// On a non-2xx answer Check relays the gate's response verbatim (status,
// headers including Location/Cache-Control/Content-Type, body) and returns
// false.
func (g *Gate) Check(w http.ResponseWriter, r *http.Request) bool {
	req := r.Clone(r.Context())
	req.Method = http.MethodGet
	req.URL = &url.URL{Path: "/api/c11n/session"}
	req.RequestURI = ""
	req.Body = http.NoBody
	req.ContentLength = 0
	req.TransferEncoding = nil
	req.Header = r.Header.Clone()
	req.Header.Del("Content-Length")
	// The edge already sanitised these, but doing it again is idempotent and
	// keeps a directly-invoked Gate from trusting a client value.
	sanitizeForwarded(req)

	originalURI := r.RequestURI
	if originalURI == "" {
		originalURI = r.URL.RequestURI()
	}
	req.Header.Set("X-Forwarded-Method", r.Method)
	req.Header.Set("X-Forwarded-Uri", originalURI)

	rec := httptest.NewRecorder()
	g.pb.ServeHTTP(rec, req)
	res := rec.Result()
	defer res.Body.Close()

	if res.StatusCode >= 200 && res.StatusCode < 300 {
		r.Header.Del("X-C11n-User")
		r.Header.Del("X-C11n-Role")
		if values := res.Header.Values("X-C11n-User"); len(values) > 0 {
			r.Header.Set("X-C11n-User", values[0])
		}
		if values := res.Header.Values("X-C11n-Role"); len(values) > 0 {
			r.Header.Set("X-C11n-Role", values[0])
		}
		return true
	}

	for k, values := range res.Header {
		w.Header()[k] = append([]string(nil), values...)
	}
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, res.Body)
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	return false
}

// sanitizeForwarded gives every in-process consumer a forwarding view that
// cannot be influenced by the client. deploy/Caddyfile was the reference: with
// no trusted_proxies, Caddy discarded the inbound X-Forwarded-* and Forwarded
// and set its own. This listener is plain HTTP behind a TLS-terminating
// ingress, so "its own" scheme is http even when the ingress says https — the
// ingress's value is as client-controlled as the browser's, and C11N_PUBLIC_URL
// (not this header) is the authoritative origin for the same-origin hooks.
func sanitizeForwarded(r *http.Request) {
	h := r.Header
	h.Del("Forwarded")
	h.Del("X-Forwarded-For")
	h.Del("X-Forwarded-Proto")
	h.Del("X-Forwarded-Host")

	proto := "http"
	if r.TLS != nil {
		proto = "https"
	}
	h.Set("X-Forwarded-Proto", proto)
	h.Set("X-Forwarded-Host", r.Host)
	host := r.RemoteAddr
	if h, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		host = h
	}
	if host != "" {
		h.Set("X-Forwarded-For", host)
	}
}
