// Package config validates the c11n binary's environment.
//
// Every value is read once, at start-up, before a listener is bound: a
// misconfigured proxy must fail with a clear message and a nonzero exit rather
// than serve a half-configured review site. Only the `serve` command validates
// these, matching the Caddyfile's role (administration commands such as
// `superuser` do not need an upstream).
package config

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"
)

// TLS modes for the reviewed upstream.
const (
	TLSVerify   = "verify"
	TLSInsecure = "insecure"
)

// Config is the validated process configuration.
type Config struct {
	// Upstream is the reviewed site (C11N_UPSTREAM). Its path is "" or "/".
	Upstream *url.URL
	// UpstreamTLS is TLSVerify or TLSInsecure (C11N_UPSTREAM_TLS).
	UpstreamTLS string
	// AdminAddr is the raw PocketBase listener (C11N_ADMIN_ADDR): admin UI,
	// superuser API and every PocketBase route at its normal root paths.
	AdminAddr string
	// PublicURL is the origin reviewers use: C11N_PUBLIC_URL, or derived from a
	// loopback --http when that is unset, or "" (see ResolvePublicURL). Only
	// LoadServe sets it.
	PublicURL string
	// OverlayDev is the vite dev server for packages/overlay (`serve --overlay-dev`,
	// see OverlayDevURL), or nil to serve the embedded bundle. The caller sets
	// it: it depends on a flag, not the environment.
	OverlayDev *url.URL
}

// The two listeners. The public one is `serve --http`'s default in c11n (not
// PocketBase's 127.0.0.1:8090), so a bare `c11n serve` needs no port flags and
// uses the same ports as the image, compose and the chart.
const (
	DefaultAdminAddr  = "127.0.0.1:8090"
	DefaultPublicAddr = "127.0.0.1:8080"
)

// Load reads and validates the environment. getenv is os.Getenv in the binary
// and a map lookup in tests. It does not know the public listener; the serve
// command uses LoadServe for that.
func Load(getenv func(string) string) (*Config, error) {
	return load(getenv)
}

// LoadServe is Load plus validation of the public listener address (the serve
// command's --http flag) and the public URL. The address itself is not stored:
// the caller already has it (PocketBase binds se.Server.Addr). The public proxy
// and the raw PocketBase mux must not share an address, or binding the admin
// listener fails with a bare "address already in use" only after PocketBase
// has booted; this fails first, with a message that names both knobs.
func LoadServe(getenv func(string) string, publicAddr string) (*Config, error) {
	cfg, err := load(getenv)
	if err != nil {
		return nil, err
	}
	if publicAddr == "" {
		publicAddr = DefaultPublicAddr
	}
	if _, _, err := net.SplitHostPort(publicAddr); err != nil {
		return nil, fmt.Errorf("--http %q is not host:port: %v", publicAddr, err)
	}
	if listenersOverlap(publicAddr, cfg.AdminAddr) {
		return nil, fmt.Errorf("--http %q and C11N_ADMIN_ADDR %q are the same listener; the public proxy and the raw PocketBase mux need different addresses (e.g. --http 127.0.0.1:8080 with C11N_ADMIN_ADDR 127.0.0.1:8090)", publicAddr, cfg.AdminAddr)
	}
	cfg.PublicURL, err = ResolvePublicURL(getenv("C11N_PUBLIC_URL"), publicAddr, cfg.AdminAddr)
	if err != nil {
		return nil, err
	}
	return cfg, nil
}

// ResolvePublicURL validates C11N_PUBLIC_URL, or derives it when unset.
//
// Set: it must be an absolute http(s) origin (links are origin +
// "/__c11n/...", so a path would break them), and on this machine it must not
// name the admin listener's port: that listener has no review routes, so
// every link would 404. That was the easiest mistake to make, because 8090 is
// PocketBase's usual port.
//
// Unset: a loopback --http is a local run, and the origin is that listener
// (http://localhost:8080), so links work and the cookie is not Secure on
// plain http. Any other bind (0.0.0.0 in a container, behind an ingress) is
// left "": the request's Host is used, and the cookie stays Secure, because
// the browser-visible origin cannot be known from the bind address. Port 0 is
// also left "": the real port is only known once bound.
func ResolvePublicURL(raw, publicAddr, adminAddr string) (string, error) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		host, port, err := net.SplitHostPort(publicAddr)
		if err != nil || port == "0" || !isLoopback(host) {
			return "", nil
		}
		return ListenURL(publicAddr), nil
	}

	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("C11N_PUBLIC_URL %q must be an absolute http or https URL, e.g. https://review.example.com", raw)
	}
	if u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("C11N_PUBLIC_URL %q must be an origin only (scheme://host[:port]): no path, query, fragment or credentials", raw)
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	if adminHost, adminPort, err := net.SplitHostPort(adminAddr); err == nil &&
		isLoopback(u.Hostname()) && port == adminPort && (isLoopback(adminHost) || isWildcard(adminHost)) {
		return "", fmt.Errorf("C11N_PUBLIC_URL %q points at the admin listener (C11N_ADMIN_ADDR %q), which has no review routes; point it at the public listener (--http %q), e.g. %s, or leave it unset for a local run", raw, adminAddr, publicAddr, ListenURL(publicAddr))
	}
	return raw, nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isWildcard(host string) bool {
	return host == "" || host == "0.0.0.0" || host == "::"
}

// listenersOverlap reports whether two host:port listeners would collide.
// It compares ports exactly and hosts after folding the wildcard and loopback
// spellings, so 0.0.0.0:8090 vs 127.0.0.1:8090 (the same port on the same
// machine) is a clash, while two different ports never is.
func listenersOverlap(a, b string) bool {
	aHost, aPort, err := net.SplitHostPort(a)
	if err != nil {
		return false
	}
	bHost, bPort, err := net.SplitHostPort(b)
	if err != nil || aPort != bPort {
		return false
	}
	fold := func(host string) string {
		switch {
		case isWildcard(host):
			return "wildcard"
		case host == "localhost":
			return "127.0.0.1"
		}
		return host
	}
	fa, fb := fold(aHost), fold(bHost)
	return fa == fb || fa == "wildcard" || fb == "wildcard"
}

func load(getenv func(string) string) (*Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}

	rawUpstream := getenv("C11N_UPSTREAM")
	if rawUpstream == "" {
		return nil, fmt.Errorf("C11N_UPSTREAM is required (an absolute http(s) URL, e.g. http://demo:5173)")
	}
	upstream, err := url.Parse(rawUpstream)
	if err != nil {
		return nil, fmt.Errorf("C11N_UPSTREAM %q is not a URL: %v", rawUpstream, err)
	}
	if upstream.Scheme != "http" && upstream.Scheme != "https" {
		return nil, fmt.Errorf("C11N_UPSTREAM %q must be an absolute http or https URL", rawUpstream)
	}
	if upstream.Host == "" {
		return nil, fmt.Errorf("C11N_UPSTREAM %q has no host", rawUpstream)
	}
	if upstream.User != nil {
		return nil, fmt.Errorf("C11N_UPSTREAM %q must not contain credentials", rawUpstream)
	}
	// Caddy's `reverse_proxy http://host:port` cannot express a base path
	// (it would strip the request path); refuse one instead of guessing.
	if upstream.Path != "" && upstream.Path != "/" {
		return nil, fmt.Errorf("C11N_UPSTREAM %q must not contain a path", rawUpstream)
	}
	if upstream.RawQuery != "" || upstream.Fragment != "" {
		return nil, fmt.Errorf("C11N_UPSTREAM %q must not contain a query or fragment", rawUpstream)
	}
	upstream.Path = ""
	upstream.RawPath = ""

	tlsMode := getenv("C11N_UPSTREAM_TLS")
	switch tlsMode {
	case "", TLSVerify:
		tlsMode = TLSVerify
	case TLSInsecure:
		// Caddy rejects tls_insecure_skip_verify on a plain-http upstream;
		// accepting it would silently mean "no TLS at all".
		if upstream.Scheme == "http" {
			return nil, fmt.Errorf("C11N_UPSTREAM_TLS=insecure requires an https upstream (C11N_UPSTREAM is %q)", rawUpstream)
		}
	default:
		return nil, fmt.Errorf("C11N_UPSTREAM_TLS must be unset, %q or %q (got %q)", TLSVerify, TLSInsecure, tlsMode)
	}

	adminAddr := getenv("C11N_ADMIN_ADDR")
	if adminAddr == "" {
		adminAddr = DefaultAdminAddr
	}
	if _, _, err := net.SplitHostPort(adminAddr); err != nil {
		return nil, fmt.Errorf("C11N_ADMIN_ADDR %q is not host:port: %v", adminAddr, err)
	}

	return &Config{
		Upstream:    upstream,
		UpstreamTLS: tlsMode,
		AdminAddr:   adminAddr,
	}, nil
}

// OverlayDevPort is the overlay's vite dev server port. Keep in sync with
// server.port in packages/overlay/vite.config.ts.
const OverlayDevPort = "5180"

// OverlayDevURL is the vite dev server `serve --overlay-dev` proxies the overlay to:
// the public listener's host on OverlayDevPort. A wildcard bind dials
// 127.0.0.1, where vite listens by default.
func OverlayDevURL(publicAddr string) *url.URL {
	host, _, err := net.SplitHostPort(publicAddr)
	if err != nil || isWildcard(host) {
		host = "127.0.0.1"
	}
	return &url.URL{Scheme: "http", Host: net.JoinHostPort(host, OverlayDevPort)}
}

// InsecureUpstream reports whether upstream certificate verification is off.
func (c *Config) InsecureUpstream() bool {
	return c.UpstreamTLS == TLSInsecure
}

// BannerInfo is what the start-up banner needs beyond the validated Config.
type BannerInfo struct {
	Version string
	// PublicAddr is the bound public listener (--http).
	PublicAddr string
	// Executable and DirArg make the command hints copy-pasteable. DirArg is
	// " --dir=<path>" when serve runs on a non-default data directory, else "".
	Executable string
	DirArg     string
	// InviteArgs are the `invite` arguments that get the operator a sign-in
	// link ("owner@example.com", or "EMAIL --role owner" with no owner yet).
	InviteArgs string
	// NeedSuperuser is true when no real superuser exists yet.
	NeedSuperuser bool
}

// Banner is the start-up summary printed once both listeners are bound. It
// replaces PocketBase's own banner, which advertised root-relative /_/ and
// /api/ URLs on the public listener, where neither exists. Each URL ends its
// line so a terminal's link detection sees nothing glued to it. It holds no
// secrets: no credentials, no query, no tokens (a sign-in link is minted on
// demand by `c11n invite`, never printed here).
func (c *Config) Banner(info BannerInfo) string {
	var b strings.Builder
	fmt.Fprintf(&b, "c11n %s is serving\n", info.Version)
	listen := ListenURL(info.PublicAddr)
	if c.PublicURL == "" || c.PublicURL == listen {
		fmt.Fprintf(&b, "  review site: %s\n", listen)
	} else {
		fmt.Fprintf(&b, "  review site: %s\n", c.PublicURL)
		fmt.Fprintf(&b, "  listening on: %s\n", listen)
	}
	fmt.Fprintf(&b, "  upstream (tls=%s): %s://%s\n", c.UpstreamTLS, c.Upstream.Scheme, strings.TrimSuffix(c.Upstream.Host, "/"))
	if c.OverlayDev != nil {
		fmt.Fprintf(&b, "  overlay (--overlay-dev): vite dev server %s, not the embedded bundle\n", c.OverlayDev)
	}
	if c.PublicURL == "" {
		b.WriteString("  C11N_PUBLIC_URL is unset: links use each request's host, and `invite` needs it set\n")
	} else if info.InviteArgs != "" {
		fmt.Fprintf(&b, "  get a sign-in link: %s invite %s%s\n", info.Executable, info.InviteArgs, info.DirArg)
	}
	fmt.Fprintf(&b, "  admin UI (superusers only, keep private): %s/_/\n", ListenURL(c.AdminAddr))
	if info.NeedSuperuser {
		fmt.Fprintf(&b, "  no superuser yet, create one with: %s superuser upsert EMAIL PASS%s\n", info.Executable, info.DirArg)
	}
	return b.String()
}

// ListenURL is the http URL a browser on this machine uses to reach a
// host:port listener: a wildcard host becomes 127.0.0.1.
func ListenURL(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "http://" + addr
	}
	if isWildcard(host) {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port)
}
