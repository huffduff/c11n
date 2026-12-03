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
	// OverlayDir is served at /__c11n/ (C11N_OVERLAY_DIR).
	OverlayDir string
	// SigninDir is served at /__c11n/auth/ (C11N_SIGNIN_DIR). It is public.
	SigninDir string
	// PublicAddr is the public proxy listener (the serve command's --http
	// flag), set only by LoadServe.
	PublicAddr string
}

// Defaults mirror the Caddyfile's per-site options.
const (
	DefaultAdminAddr  = "127.0.0.1:8090"
	DefaultPublicAddr = "127.0.0.1:8090"
	DefaultOverlay    = "/srv/overlay"
	DefaultSignin     = "/srv/signin"
)

// Load reads and validates the environment. getenv is os.Getenv in the binary
// and a map lookup in tests. It does not know the public listener; the serve
// command uses LoadServe for that.
func Load(getenv func(string) string) (*Config, error) {
	return load(getenv)
}

// LoadServe is Load plus the public listener address (the serve command's
// --http flag). The public proxy and the raw PocketBase mux must not share an
// address: both defaulted to 127.0.0.1:8090, and binding the admin listener
// then failed with a bare "address already in use" only after PocketBase had
// booted. A plain `c11n serve` with no C11N_ADMIN_ADDR is a configuration
// mistake, so it fails here with a message that names both knobs.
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
	cfg.PublicAddr = publicAddr
	return cfg, nil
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
		switch host {
		case "", "0.0.0.0", "::", "[::]":
			return "wildcard"
		case "localhost":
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

	overlayDir := getenv("C11N_OVERLAY_DIR")
	if overlayDir == "" {
		overlayDir = DefaultOverlay
	}
	signinDir := getenv("C11N_SIGNIN_DIR")
	if signinDir == "" {
		signinDir = DefaultSignin
	}
	for _, dir := range []struct{ name, path string }{
		{"C11N_OVERLAY_DIR", overlayDir},
		{"C11N_SIGNIN_DIR", signinDir},
	} {
		info, err := os.Stat(dir.path)
		if err != nil {
			return nil, fmt.Errorf("%s %q: %v", dir.name, dir.path, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("%s %q is not a directory", dir.name, dir.path)
		}
	}

	return &Config{
		Upstream:    upstream,
		UpstreamTLS: tlsMode,
		AdminAddr:   adminAddr,
		OverlayDir:  overlayDir,
		SigninDir:   signinDir,
	}, nil
}

// InsecureUpstream reports whether upstream certificate verification is off.
func (c *Config) InsecureUpstream() bool {
	return c.UpstreamTLS == TLSInsecure
}

// Redacted returns a log-safe description: no credentials, no query.
func (c *Config) Redacted() string {
	host := c.Upstream.Host
	return fmt.Sprintf("upstream=%s://%s tls=%s admin=%s", c.Upstream.Scheme, strings.TrimSuffix(host, "/"), c.UpstreamTLS, c.AdminAddr)
}
