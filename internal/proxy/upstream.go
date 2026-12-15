package proxy

import (
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"

	"github.com/huffduff/c11n/internal/inject"
)

// NewUpstream builds the reviewed-site proxy with the Caddyfile's request and
// response policy. script is the tag injected into HTML (inject.Script, or
// inject.DevScript with an overlay dev server).
func NewUpstream(target *url.URL, insecureTLS bool, script string) *httputil.ReverseProxy {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// We ask the upstream for identity encoding; never let the transport
	// negotiate gzip behind our back (that would hide Content-Encoding and
	// break the injection's plaintext assumption).
	transport.DisableCompression = true
	if insecureTLS {
		// Opt-in only, for a self-signed https upstream (e.g. a local vite
		// dev server). config.Load rejects it for http:// upstreams.
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // explicit C11N_UPSTREAM_TLS=insecure
	}

	return &httputil.ReverseProxy{
		Transport: transport,
		// SSE and HTML both need immediate flushes.
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			// Caddy forwards the inbound Host unchanged.
			pr.Out.Host = pr.In.Host
			pr.SetXForwarded()
			// Plaintext for `replace`.
			pr.Out.Header.Set("Accept-Encoding", "identity")
			// I-2: the reviewed app never sees the session cookie.
			stripSessionCookie(pr.Out.Header)
		},
		ModifyResponse: func(res *http.Response) error {
			return modifyUpstreamResponse(res, script)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			// No URL, no query string (tokens) in any log line.
			http.Error(w, "bad gateway", http.StatusBadGateway)
		},
	}
}

func modifyUpstreamResponse(res *http.Response, script string) error {
	renameSessionSetCookies(res.Header)
	// staging-review tradeoff: the injected script must be allowed to run.
	res.Header.Del("Content-Security-Policy")

	if !isHTML(res.Header.Get("Content-Type")) {
		return nil
	}

	// A gated page must not be replayed from the browser cache after the
	// session ends.
	res.Header.Set("Cache-Control", "private, no-store")

	if !injectionApplies(res) {
		// HEAD/204/304 have no body to edit, and a compressed body is passed
		// through untouched (Content-Length stays meaningful).
		return nil
	}
	res.Header.Del("Content-Length")
	res.ContentLength = -1
	res.Body = &injectedBody{Reader: inject.NewReaderScript(res.Body, script), Closer: res.Body}
	return nil
}

func injectionApplies(res *http.Response) bool {
	if res.Request == nil || res.Request.Method == http.MethodHead {
		return false
	}
	if res.StatusCode < 200 || res.StatusCode == http.StatusNoContent || res.StatusCode == http.StatusNotModified {
		return false
	}
	// A partial response is a byte range of a representation: injecting into
	// it would corrupt both the range (Content-Range's length no longer
	// matches) and the document. Caddy's `replace` ran on every HTML body,
	// but a Range request is the one case where the overlay must simply not
	// load.
	if res.StatusCode == http.StatusPartialContent || res.Header.Get("Content-Range") != "" {
		return false
	}
	enc := strings.TrimSpace(res.Header.Get("Content-Encoding"))
	return enc == "" || strings.EqualFold(enc, "identity")
}

type injectedBody struct {
	io.Reader
	io.Closer
}

func isHTML(contentType string) bool {
	mediaType := strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0])
	return strings.EqualFold(mediaType, "text/html")
}

// stripSessionCookie removes every c11n_session pair from the request Cookie
// headers, preserving the app's own cookies in their original order and the
// line structure (net/http allows several Cookie header lines). The header is
// deleted only when nothing is left.
func stripSessionCookie(h http.Header) {
	raw := h["Cookie"]
	if len(raw) == 0 {
		return
	}
	out := make([]string, 0, len(raw))
	for _, line := range raw {
		kept := make([]string, 0, 4)
		for _, part := range strings.Split(line, ";") {
			pair := strings.TrimSpace(part)
			if pair == "" {
				continue
			}
			name := pair
			if i := strings.IndexByte(pair, '='); i >= 0 {
				name = pair[:i]
			}
			if name == "c11n_session" {
				continue
			}
			kept = append(kept, pair)
		}
		if len(kept) > 0 {
			out = append(out, strings.Join(kept, "; "))
		}
	}
	if len(out) == 0 {
		h.Del("Cookie")
		return
	}
	h["Cookie"] = out
}

// renameSessionSetCookies rewrites a c11n_session Set-Cookie (name matched
// case-insensitively, leading whitespace tolerated) into an inert
// c11n_blocked cookie. The reviewed app cannot replace the bearer, and its own
// cookies in the same response are untouched.
func renameSessionSetCookies(h http.Header) {
	values := h.Values("Set-Cookie")
	changed := false
	for i, v := range values {
		trimmed := strings.TrimLeft(v, " \t")
		const prefix = "c11n_session="
		if len(trimmed) >= len(prefix) && strings.EqualFold(trimmed[:len(prefix)], prefix) {
			values[i] = "c11n_blocked=" + trimmed[len(prefix):]
			changed = true
		}
	}
	if changed {
		h["Set-Cookie"] = values
	}
}
