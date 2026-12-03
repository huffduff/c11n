package proxy

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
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

	originalURI := r.RequestURI
	if originalURI == "" {
		originalURI = r.URL.RequestURI()
	}
	req.Header.Set("X-Forwarded-Method", r.Method)
	req.Header.Set("X-Forwarded-Uri", originalURI)
	req.Header.Set("X-Forwarded-Host", r.Host)
	req.Header.Set("X-Forwarded-Proto", requestScheme(r))
	req.Header.Set("X-Forwarded-For", forwardedFor(r))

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

// requestScheme is Caddy's {http.request.scheme}: TLS or a trusted
// X-Forwarded-Proto set by a TLS-terminating front end, else http.
func requestScheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	if proto := r.Header.Get("X-Forwarded-Proto"); proto != "" {
		return proto
	}
	return "http"
}

// forwardedFor appends the direct peer to any existing X-Forwarded-For, the
// way a reverse proxy does.
func forwardedFor(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	prior := strings.TrimSpace(r.Header.Get("X-Forwarded-For"))
	if prior == "" {
		return host
	}
	if host == "" {
		return prior
	}
	return prior + ", " + host
}
