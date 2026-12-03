package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// envMap turns a map into the getenv shape, with the two directory defaults
// pointed at real temp directories unless a test overrides them.
func envMap(t *testing.T, kv map[string]string) func(string) string {
	t.Helper()
	base := map[string]string{
		"C11N_UPSTREAM":    "http://demo:5173",
		"C11N_OVERLAY_DIR": t.TempDir(),
		"C11N_SIGNIN_DIR":  t.TempDir(),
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
	dirs := map[string]string{
		"C11N_OVERLAY_DIR": t.TempDir(),
		"C11N_SIGNIN_DIR":  t.TempDir(),
	}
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
				return dirs[k]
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
		// Both defaults are 127.0.0.1:8090: a bare `c11n serve` must refuse.
		{"both defaults", "", "", "same listener"},
		{"explicit same", "127.0.0.1:8090", "127.0.0.1:8090", "same listener"},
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

func TestLoadServeAcceptsDistinctListeners(t *testing.T) {
	cfg, err := LoadServe(envMap(t, map[string]string{"C11N_ADMIN_ADDR": "127.0.0.1:18090"}), "127.0.0.1:18080")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PublicAddr != "127.0.0.1:18080" {
		t.Errorf("public = %q", cfg.PublicAddr)
	}
	if cfg.AdminAddr != "127.0.0.1:18090" {
		t.Errorf("admin = %q", cfg.AdminAddr)
	}
	// Load alone does not impose a public listener: administration commands
	// (superuser, migrate) never bind one.
	if cfg, err := Load(envMap(t, nil)); err != nil || cfg.PublicAddr != "" {
		t.Fatalf("Load: cfg = %+v, err = %v", cfg, err)
	}
}

func TestLoadDirectoriesMustExist(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, key, value, want string
	}{
		{"missing overlay", "C11N_OVERLAY_DIR", filepath.Join(t.TempDir(), "nope"), "no such file"},
		{"overlay is a file", "C11N_OVERLAY_DIR", file, "is not a directory"},
		{"missing signin", "C11N_SIGNIN_DIR", filepath.Join(t.TempDir(), "nope"), "no such file"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load(envMap(t, map[string]string{tc.key: tc.value}))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
		})
	}
}
