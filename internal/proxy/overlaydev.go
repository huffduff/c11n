package proxy

import (
	"net/http"
	"net/http/httputil"
	"net/url"
)

// NewOverlayDev proxies the overlay's /__c11n/ routes to a vite dev server for
// packages/overlay (`serve --overlay-dev`), HMR websocket included. It replaces the
// embedded bundle for local development only. The vite server runs with base
// /__c11n/, so paths are forwarded unchanged. The PocketBase and sign-in
// prefixes are routed before this, so they never reach vite.
func NewOverlayDev(target *url.URL) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			// SetURL also sets Host to the dev server's, which vite's
			// allowedHosts check accepts (the review host would not be).
			pr.SetURL(target)
			pr.SetXForwarded()
			// I-2 holds here too: the dev server never sees the session.
			stripSessionCookie(pr.Out.Header)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "overlay dev server unreachable at "+target.String()+
				" (serve --overlay-dev): start it with `npm run dev -w packages/overlay`", http.StatusBadGateway)
		},
	}
}
