package config

import (
	"strings"
	"testing"
)

// envMap turns a map into the getenv shape with a valid upstream unless a
// test overrides it.
func envMap(t *testing.T, kv map[string]string) func(string) string {
	t.Helper()
	base := map[string]string{
		"C11N_UPSTREAM": "http://demo:5173",
	}
	for k, v := range kv {
		base[k] = v
	}
	return func(k string) string { return base[k] }
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(envMap(t, nil))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Upstream.String() != "http://demo:5173" {
		t.Errorf("upstream = %q", cfg.Upstream)
	}
	if cfg.UpstreamTLS != TLSVerify {
		t.Errorf("tls = %q, want verify", cfg.UpstreamTLS)
	}
	if cfg.AdminAddr != DefaultAdminAddr {
		t.Errorf("admin = %q", cfg.AdminAddr)
	}
	if cfg.InsecureUpstream() {
		t.Error("default must verify upstream TLS")
	}
}

func TestLoadUpstreamValidation(t *testing.T) {
	cases := []struct {
		name, upstream, wantErr string
	}{
		{"missing", "", "C11N_UPSTREAM is required"},
		{"relative", "demo:5173", "absolute http or https"},
		{"ftp", "ftp://demo", "absolute http or https"},
		{"no host", "http://", "no host"},
		{"path", "http://demo/base", "must not contain a path"},
		{"query", "http://demo/?x=1", "must not contain a query or fragment"},
		{"credentials", "http://u:p@demo", "must not contain credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := func(k string) string {
				if k == "C11N_UPSTREAM" {
					return tc.upstream
				}
				return ""
			}
			_, err := Load(env)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want substring %q", err, tc.wantErr)
			}
		})
	}
}

func TestLoadTrailingSlashUpstreamIsAccepted(t *testing.T) {
	cfg, err := Load(envMap(t, map[string]string{"C11N_UPSTREAM": "https://demo/"}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Upstream.Path != "" {
		t.Errorf("path = %q, want empty", cfg.Upstream.Path)
	}
}

func TestLoadTLSModes(t *testing.T) {
	cases := []struct {
		name, upstream, mode string
		wantErr              string
	}{
		{"unset", "https://demo", "", ""},
		{"verify", "https://demo", "verify", ""},
		{"insecure https", "https://demo", "insecure", ""},
		{"insecure http rejected", "http://demo", "insecure", "requires an https upstream"},
		{"bogus", "https://demo", "nope", "C11N_UPSTREAM_TLS must be"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, err := Load(envMap(t, map[string]string{
				"C11N_UPSTREAM":     tc.upstream,
				"C11N_UPSTREAM_TLS": tc.mode,
			}))
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if cfg.InsecureUpstream() != (tc.mode == "insecure") {
				t.Errorf("insecure = %v", cfg.InsecureUpstream())
			}
		})
	}
}

func TestOverlayDevURL(t *testing.T) {
	for addr, want := range map[string]string{
		"127.0.0.1:8080":   "http://127.0.0.1:5180",
		"localhost:18080":  "http://localhost:5180",
		"[::1]:8080":       "http://[::1]:5180",
		"192.168.1.5:8080": "http://192.168.1.5:5180",
		"0.0.0.0:8080":     "http://127.0.0.1:5180",
		":8080":            "http://127.0.0.1:5180",
		"[::]:8080":        "http://127.0.0.1:5180",
		"not-a-host-port":  "http://127.0.0.1:5180",
	} {
		if got := OverlayDevURL(addr).String(); got != want {
			t.Errorf("OverlayDevURL(%q) = %q, want %q", addr, got, want)
		}
	}
}

func TestLoadAdminAddr(t *testing.T) {
	if _, err := Load(envMap(t, map[string]string{"C11N_ADMIN_ADDR": "not-an-address"})); err == nil {
		t.Fatal("expected an error")
	}
	cfg, err := Load(envMap(t, map[string]string{"C11N_ADMIN_ADDR": "127.0.0.1:1234"}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AdminAddr != "127.0.0.1:1234" {
		t.Errorf("admin = %q", cfg.AdminAddr)
	}
}

func TestLoadServeRejectsSharedListener(t *testing.T) {
	cases := []struct {
		name, envAdmin, public, wantErr string
	}{
		{"explicit same", "127.0.0.1:8090", "127.0.0.1:8090", "same listener"},
		{"public on the admin default", "", "127.0.0.1:8090", "same listener"},
		{"wildcard overlaps loopback", "127.0.0.1:8090", "0.0.0.0:8090", "same listener"},
		{"localhost overlaps loopback", "localhost:8090", "127.0.0.1:8090", "same listener"},
		{"public is not host:port", "127.0.0.1:8090", "nonsense", "not host:port"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{}
			if tc.envAdmin != "" {
				env["C11N_ADMIN_ADDR"] = tc.envAdmin
			}
			_, err := LoadServe(envMap(t, env), tc.public)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want substring %q", err, tc.wantErr)
			}
		})
	}
}

// A bare `c11n serve` (no --http, no C11N_ADMIN_ADDR) is a working config:
// public 8080, admin 8090, and a local origin derived from the listener.
func TestLoadServeDefaults(t *testing.T) {
	cfg, err := LoadServe(envMap(t, nil), "")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AdminAddr != "127.0.0.1:8090" || cfg.PublicURL != "http://127.0.0.1:8080" {
		t.Errorf("admin = %q, public URL = %q", cfg.AdminAddr, cfg.PublicURL)
	}
	if _, err := LoadServe(envMap(t, map[string]string{"C11N_PUBLIC_URL": "http://localhost:8090"}), "localhost:8080"); err == nil ||
		!strings.Contains(err.Error(), "admin listener") {
		t.Errorf("a public URL on the admin port: err = %v", err)
	}
}

func TestResolvePublicURL(t *testing.T) {
	const admin = "127.0.0.1:8090"
	ok := []struct{ raw, public, want string }{
		// Unset + loopback --http: a local run, derived.
		{"", "localhost:8080", "http://localhost:8080"},
		{"", "127.0.0.1:18080", "http://127.0.0.1:18080"},
		{"", "[::1]:8080", "http://[::1]:8080"},
		// Unset + any other bind: unknown, left to the request Host.
		{"", "0.0.0.0:8080", ""},
		{"", ":8080", ""},
		{"", "10.0.0.5:8080", ""},
		{"", "127.0.0.1:0", ""},
		// Set: trimmed and kept.
		{" https://review.example.com/ ", "0.0.0.0:8080", "https://review.example.com"},
		{"http://localhost:8080", "localhost:8080", "http://localhost:8080"},
		// Behind a port-forward the public URL's port is the forward's.
		{"http://127.0.0.1:28080", "0.0.0.0:8080", "http://127.0.0.1:28080"},
		// 8090 on a remote host is not this machine's admin listener.
		{"https://review.example.com:8090", "0.0.0.0:8080", "https://review.example.com:8090"},
	}
	for _, tc := range ok {
		got, err := ResolvePublicURL(tc.raw, tc.public, admin)
		if err != nil || got != tc.want {
			t.Errorf("ResolvePublicURL(%q, %q) = %q, %v; want %q", tc.raw, tc.public, got, err, tc.want)
		}
	}

	bad := []struct{ raw, admin, want string }{
		{"http://localhost:8090", admin, "admin listener"},
		{"http://127.0.0.1:8090/", "0.0.0.0:8090", "admin listener"},
		{"http://localhost", "127.0.0.1:80", "admin listener"},
		{"localhost:8080", admin, "absolute http or https"},
		{"ftp://review.example.com", admin, "absolute http or https"},
		{"https://review.example.com/app", admin, "origin only"},
		{"https://u:p@review.example.com", admin, "origin only"},
	}
	for _, tc := range bad {
		if _, err := ResolvePublicURL(tc.raw, "localhost:8080", tc.admin); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("ResolvePublicURL(%q) err = %v, want %q", tc.raw, err, tc.want)
		}
	}
}

func TestListenURL(t *testing.T) {
	cases := map[string]string{
		"localhost:8080": "http://localhost:8080",
		"0.0.0.0:8080":   "http://127.0.0.1:8080",
		":8080":          "http://127.0.0.1:8080",
		"[::]:8090":      "http://127.0.0.1:8090",
		"[::1]:8090":     "http://[::1]:8090",
	}
	for addr, want := range cases {
		if got := ListenURL(addr); got != want {
			t.Errorf("ListenURL(%q) = %q, want %q", addr, got, want)
		}
	}
}

func TestBanner(t *testing.T) {
	cfg, err := Load(envMap(t, map[string]string{"C11N_ADMIN_ADDR": "0.0.0.0:8090"}))
	if err != nil {
		t.Fatal(err)
	}
	info := BannerInfo{Version: "1.2.3", PublicAddr: "0.0.0.0:8080", Executable: "c11n", InviteArgs: "EMAIL --role owner"}

	// No public URL (a container bind with C11N_PUBLIC_URL unset).
	got := cfg.Banner(info)
	for _, want := range []string{
		"c11n 1.2.3 is serving\n",
		"review site: http://127.0.0.1:8080\n",
		"upstream (tls=verify): http://demo:5173\n",
		"C11N_PUBLIC_URL is unset",
		"admin UI (superusers only, keep private): http://127.0.0.1:8090/_/\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("banner missing %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "listening on") || strings.Contains(got, "superuser upsert") || strings.Contains(got, "get a sign-in link") || strings.Contains(got, "--overlay-dev") {
		t.Errorf("unexpected lines:\n%s", got)
	}

	cfg.PublicURL = "https://review.example.com"
	info.NeedSuperuser = true
	got = cfg.Banner(info)
	for _, want := range []string{
		"review site: https://review.example.com\n",
		"listening on: http://127.0.0.1:8080\n",
		"get a sign-in link: c11n invite EMAIL --role owner\n",
		"create one with: c11n superuser upsert EMAIL PASS\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("banner missing %q:\n%s", want, got)
		}
	}

	// A non-default data directory is spelled out, so the hint still works.
	info.DirArg = " --dir=/srv/c11n"
	got = cfg.Banner(info)
	for _, want := range []string{
		"get a sign-in link: c11n invite EMAIL --role owner --dir=/srv/c11n\n",
		"create one with: c11n superuser upsert EMAIL PASS --dir=/srv/c11n\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("banner missing %q:\n%s", want, got)
		}
	}
}

func TestLoadServeAcceptsDistinctListeners(t *testing.T) {
	cfg, err := LoadServe(envMap(t, map[string]string{"C11N_ADMIN_ADDR": "127.0.0.1:18090"}), "127.0.0.1:18080")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AdminAddr != "127.0.0.1:18090" {
		t.Errorf("admin = %q", cfg.AdminAddr)
	}
	// Load alone does not impose a public listener: administration commands
	// (superuser, migrate) never bind one.
	if _, err := Load(envMap(t, nil)); err != nil {
		t.Fatalf("Load: err = %v", err)
	}
}
