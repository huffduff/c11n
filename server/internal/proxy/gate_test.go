package proxy

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type gateCall struct {
	req  *http.Request
	body string
}

func TestGateForwardsOriginalShape(t *testing.T) {
	var got gateCall
	pb := handlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = gateCall{req: r.Clone(r.Context()), body: string(b)}
		w.Header().Set("X-C11n-User", "user_1")
		w.Header().Set("X-C11n-Role", "team")
		w.WriteHeader(http.StatusOK)
	})
	g := NewGate(pb)

	req := httptest.NewRequest(http.MethodPost, "/pricing?utm=1", strings.NewReader("ignored body"))
	req.Host = "review.test"
	req.Header.Set("Cookie", "a=1; c11n_session=secret")
	req.Header.Set("Accept", "text/html")
	req.Header.Set("X-Forwarded-For", "203.0.113.9")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Forwarded", "for=203.0.113.9")
	req.RemoteAddr = "10.0.0.1:5555"
	rec := httptest.NewRecorder()

	if !g.Check(rec, req) {
		t.Fatalf("gate rejected: %d %s", rec.Code, rec.Body.String())
	}

	if got.req.Method != http.MethodGet || got.req.URL.Path != "/api/c11n/session" {
		t.Errorf("gate request = %s %s", got.req.Method, got.req.URL.Path)
	}
	if got.body != "" {
		t.Errorf("gate received a body: %q", got.body)
	}
	if got.req.ContentLength != 0 {
		t.Errorf("ContentLength = %d", got.req.ContentLength)
	}
	if got.req.Header.Get("X-Forwarded-Method") != http.MethodPost {
		t.Errorf("X-Forwarded-Method = %q", got.req.Header.Get("X-Forwarded-Method"))
	}
	if got.req.Header.Get("X-Forwarded-Uri") != "/pricing?utm=1" {
		t.Errorf("X-Forwarded-Uri = %q", got.req.Header.Get("X-Forwarded-Uri"))
	}
	if got.req.Header.Get("X-Forwarded-Host") != "review.test" {
		t.Errorf("X-Forwarded-Host = %q", got.req.Header.Get("X-Forwarded-Host"))
	}
	if got.req.Header.Get("X-Forwarded-Proto") != "http" {
		t.Errorf("X-Forwarded-Proto = %q, want this listener's http (client said https)", got.req.Header.Get("X-Forwarded-Proto"))
	}
	// Trust nothing: the direct peer replaces, never extends, a client value.
	if xff := got.req.Header.Get("X-Forwarded-For"); xff != "10.0.0.1" {
		t.Errorf("X-Forwarded-For = %q, want the direct peer only", xff)
	}
	if got.req.Header.Get("Forwarded") != "" {
		t.Errorf("Forwarded survived: %q", got.req.Header.Get("Forwarded"))
	}
	if got.req.Header.Get("Cookie") != "a=1; c11n_session=secret" {
		t.Errorf("Cookie = %q", got.req.Header.Get("Cookie"))
	}
	if got.req.Header.Get("Accept") != "text/html" {
		t.Errorf("Accept = %q", got.req.Header.Get("Accept"))
	}

	// copy_headers: the gate's identity replaces anything the client sent.
	if req.Header.Get("X-C11n-User") != "user_1" || req.Header.Get("X-C11n-Role") != "team" {
		t.Errorf("copied headers = %q / %q", req.Header.Get("X-C11n-User"), req.Header.Get("X-C11n-Role"))
	}
}

func TestGateDropsForgedIdentityHeaders(t *testing.T) {
	pb := handlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK) // no identity: e.g. an anonymous-but-allowed case
	})
	req := httptest.NewRequest(http.MethodGet, "http://review.test/", nil)
	req.Header.Set("X-C11n-User", "admin")
	req.Header.Set("X-C11n-Role", "owner")
	if !NewGate(pb).Check(httptest.NewRecorder(), req) {
		t.Fatal("gate rejected")
	}
	if v := req.Header.Get("X-C11n-User"); v != "" {
		t.Errorf("X-C11n-User survived: %q", v)
	}
	if v := req.Header.Get("X-C11n-Role"); v != "" {
		t.Errorf("X-C11n-Role survived: %q", v)
	}
}

func TestGateRelaysNon2xxVerbatim(t *testing.T) {
	pb := handlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Location", "/__c11n/auth/?reason=expired&next=%2Fpricing")
		w.WriteHeader(http.StatusFound)
		_, _ = w.Write([]byte("redirecting"))
	})
	req := httptest.NewRequest(http.MethodGet, "http://review.test/pricing", nil)
	rec := httptest.NewRecorder()

	if NewGate(pb).Check(rec, req) {
		t.Fatal("302 must not pass the gate")
	}
	if rec.Code != http.StatusFound {
		t.Errorf("status = %d", rec.Code)
	}
	if got := rec.Header().Get("Location"); got != "/__c11n/auth/?reason=expired&next=%2Fpricing" {
		t.Errorf("Location = %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
	if got := rec.Header().Get("Content-Type"); !strings.Contains(got, "text/html") {
		t.Errorf("Content-Type = %q", got)
	}
	if rec.Body.String() != "redirecting" {
		t.Errorf("body = %q", rec.Body.String())
	}
}

func TestGateRelays401JSON(t *testing.T) {
	pb := handlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"message":"no session"}`))
	})
	req := httptest.NewRequest(http.MethodGet, "http://review.test/__c11n/overlay.js", nil)
	req.Header.Set("Accept", "*/*")
	rec := httptest.NewRecorder()
	if NewGate(pb).Check(rec, req) {
		t.Fatal("401 must not pass")
	}
	if rec.Code != http.StatusUnauthorized || rec.Body.String() != `{"message":"no session"}` {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

func handlerFunc(fn func(http.ResponseWriter, *http.Request)) http.Handler {
	return http.HandlerFunc(fn)
}
