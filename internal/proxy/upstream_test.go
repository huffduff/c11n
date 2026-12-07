package proxy

import (
	"bufio"
	"compress/gzip"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

func newProxyTo(t *testing.T, upstream string) *httptest.Server {
	t.Helper()
	target, err := url.Parse(upstream)
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(Options{
		PocketBase: &routesPB{},
		Upstream:   target,
		Overlay:    fstest.MapFS{},
		Signin:     fstest.MapFS{},
	})
	if err != nil {
		t.Fatal(err)
	}
	return httptest.NewServer(h)
}

func get(t *testing.T, client *http.Client, target string, headers map[string]string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "review.test"
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	return res
}

func TestUpstreamHeaderPolicy(t *testing.T) {
	var (
		mu       sync.Mutex
		seen     http.Header
		seenHost string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = r.Header.Clone()
		seenHost = r.Host
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()

	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	for _, tc := range []struct {
		name, cookie, wantCookie string
	}{
		{"first", "c11n_session=secret; a=1; b=2", "a=1; b=2"},
		{"middle", "a=1; c11n_session=secret; b=2", "a=1; b=2"},
		{"last", "a=1; b=2; c11n_session=secret", "a=1; b=2"},
		{"only", "c11n_session=secret", ""},
		{"multiple", "c11n_session=one; a=1; c11n_session=two", "a=1"},
		{"none", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{
				"Accept-Encoding": "gzip, br",
				"Authorization":   "Bearer the-apps-own-token",
			}
			if tc.cookie != "" {
				headers["Cookie"] = tc.cookie
			}
			res := get(t, http.DefaultClient, proxyServer.URL+"/", headers)
			if res.StatusCode != http.StatusOK {
				t.Fatalf("status = %d", res.StatusCode)
			}
			mu.Lock()
			defer mu.Unlock()
			if got := seen.Get("Cookie"); got != tc.wantCookie {
				t.Errorf("upstream Cookie = %q, want %q", got, tc.wantCookie)
			}
			if got := seen.Get("Accept-Encoding"); got != "identity" {
				t.Errorf("Accept-Encoding = %q", got)
			}
			if got := seen.Get("Authorization"); got != "Bearer the-apps-own-token" {
				t.Errorf("Authorization = %q (the app's own header must pass through)", got)
			}
			if seenHost != "review.test" {
				t.Errorf("Host = %q", seenHost)
			}
			if got := seen.Get("X-C11n-User"); got != "user_1" {
				t.Errorf("X-C11n-User = %q", got)
			}
			if got := seen.Get("X-Forwarded-Host"); got != "review.test" {
				t.Errorf("X-Forwarded-Host = %q", got)
			}
		})
	}
}

func TestUpstreamSetCookieAndCSPPolicy(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Add("Set-Cookie", "c11n_session=evil; Path=/; HttpOnly")
		w.Header().Add("Set-Cookie", " a=1; Path=/")
		w.Header().Add("Set-Cookie", "C11N_SESSION=upper; Path=/")
		w.Header().Add("Set-Cookie", "other=c11n_session=not-a-name")
		w.Header().Set("Content-Security-Policy", "default-src 'none'")
		w.Header().Set("X-App", "kept")
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<html><head></head><body>hi</body></html>"))
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	res := get(t, http.DefaultClient, proxyServer.URL+"/", nil)
	cookies := res.Header.Values("Set-Cookie")
	want := []string{"c11n_blocked=evil; Path=/; HttpOnly", "a=1; Path=/", "c11n_blocked=upper; Path=/", "other=c11n_session=not-a-name"}
	if len(cookies) != len(want) {
		t.Fatalf("Set-Cookie = %#v", cookies)
	}
	for i := range want {
		// net/http trims optional leading whitespace on the wire; the rename
		// still has to accept it (covered in the unit test below).
		if strings.TrimSpace(cookies[i]) != want[i] {
			t.Errorf("Set-Cookie[%d] = %q, want %q", i, cookies[i], want[i])
		}
	}
	if got := res.Header.Get("Content-Security-Policy"); got != "" {
		t.Errorf("CSP survived: %q", got)
	}
	if got := res.Header.Get("X-App"); got != "kept" {
		t.Errorf("X-App = %q", got)
	}
	if got := res.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
	body, _ := io.ReadAll(res.Body)
	if !strings.Contains(string(body), injectScript) {
		t.Errorf("injected body = %q", body)
	}
	if got := res.Header.Get("Content-Length"); got != "" {
		t.Errorf("Content-Length = %q, must be removed", got)
	}
}

const injectScript = `<script src="/__c11n/overlay.js" defer></script>`

func TestInjectionIsResponseTypeBased(t *testing.T) {
	js := "const x = '</head>'; // application/javascript must not be mangled"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/script.js":
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte(js))
		case "/json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"html":"</head>"}`))
		case "/upper":
			w.Header().Set("Content-Type", "TEXT/HTML; charset=utf-8")
			_, _ = io.WriteString(w, "<html><HEAD></HEAD><body>x</body></html>")
		case "/nohead":
			w.Header().Set("Content-Type", "text/html")
			_, _ = io.WriteString(w, "<html><body>x</body></html>")
		case "/empty":
			w.Header().Set("Content-Type", "text/html")
		default:
			w.Header().Set("Content-Type", "text/html")
			_, _ = io.WriteString(w, "<html><head><title>t</title></head><body>x</body></html>")
		}
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	t.Run("js untouched", func(t *testing.T) {
		res := get(t, http.DefaultClient, proxyServer.URL+"/script.js", map[string]string{"Accept": "text/html"})
		body, _ := io.ReadAll(res.Body)
		if string(body) != js {
			t.Errorf("body = %q", body)
		}
		// Non-HTML keeps its Content-Length: only injection forces chunked.
		if got := res.Header.Get("Content-Length"); got == "" {
			t.Error("Content-Length was removed from a non-HTML response")
		}
	})
	t.Run("json untouched", func(t *testing.T) {
		res := get(t, http.DefaultClient, proxyServer.URL+"/json", map[string]string{"Accept": "text/html"})
		body, _ := io.ReadAll(res.Body)
		if string(body) != `{"html":"</head>"}` {
			t.Errorf("body = %q", body)
		}
	})
	t.Run("uppercase html", func(t *testing.T) {
		res := get(t, http.DefaultClient, proxyServer.URL+"/upper", nil)
		body, _ := io.ReadAll(res.Body)
		if want := "<html><HEAD>" + injectScript + "</HEAD><body>x</body></html>"; string(body) != want {
			t.Errorf("body = %q", body)
		}
	})
	t.Run("body fallback", func(t *testing.T) {
		res := get(t, http.DefaultClient, proxyServer.URL+"/nohead", nil)
		body, _ := io.ReadAll(res.Body)
		if want := "<html>" + injectScript + "<body>x</body></html>"; string(body) != want {
			t.Errorf("body = %q", body)
		}
	})
	t.Run("empty html gets the script", func(t *testing.T) {
		res := get(t, http.DefaultClient, proxyServer.URL+"/empty", nil)
		body, _ := io.ReadAll(res.Body)
		if string(body) != injectScript {
			t.Errorf("body = %q", body)
		}
	})
}

func TestInjectionAcrossUpstreamFlush(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html><hea")
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, "d><body>x</body></html>")
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	res := get(t, http.DefaultClient, proxyServer.URL+"/", nil)
	body, _ := io.ReadAll(res.Body)
	want := "<html><head>" + injectScript + "<body>x</body></html>"
	if string(body) != want {
		t.Errorf("body = %q\nwant %q", body, want)
	}
}

func TestHeadAndNotModifiedAreNotInjected(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/304" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", "7")
			return
		}
		_, _ = io.WriteString(w, "<head></head>")
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	req, _ := http.NewRequest(http.MethodHead, proxyServer.URL+"/", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if len(body) != 0 {
		t.Errorf("HEAD body = %q", body)
	}
	if strings.Contains(string(body), injectScript) {
		t.Error("HEAD was injected")
	}

	res2 := get(t, http.DefaultClient, proxyServer.URL+"/304", nil)
	if res2.StatusCode != http.StatusNotModified {
		t.Errorf("status = %d", res2.StatusCode)
	}
	body2, _ := io.ReadAll(res2.Body)
	if strings.Contains(string(body2), injectScript) {
		t.Error("304 was injected")
	}
}

func TestCompressedHTMLPassesThrough(t *testing.T) {
	var compressed []byte
	{
		var b strings.Builder
		zw := gzip.NewWriter(&b)
		_, _ = zw.Write([]byte("<html><head></head><body>x</body></html>"))
		_ = zw.Close()
		compressed = []byte(b.String())
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Encoding", "gzip")
		_, _ = w.Write(compressed)
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	res := get(t, client, proxyServer.URL+"/", nil)
	body, _ := io.ReadAll(res.Body)
	if string(body) != string(compressed) {
		t.Error("compressed body was modified")
	}
	if got := res.Header.Get("Content-Encoding"); got != "gzip" {
		t.Errorf("Content-Encoding = %q", got)
	}
}

func TestUpstreamErrorIs502(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	upstreamURL := upstream.URL
	upstream.Close()

	proxyServer := newProxyTo(t, upstreamURL)
	defer proxyServer.Close()
	res := get(t, http.DefaultClient, proxyServer.URL+"/", nil)
	if res.StatusCode != http.StatusBadGateway {
		t.Errorf("status = %d", res.StatusCode)
	}
}

// TestSSEStreams proves the proxy does not buffer: the first event arrives
// while the upstream is still holding the response open.
func TestSSEStreams(t *testing.T) {
	first := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, "data: one\n\n")
		w.(http.Flusher).Flush()
		close(first)
		<-release
		_, _ = io.WriteString(w, "data: two\n\n")
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()
	// Release the parked handler on every exit path, so a failure's
	// proxyServer.Close cannot block on it and turn into a timeout panic.
	// Defers run LIFO: this, registered last, runs first.
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()

	// A buffering regression delivers no headers at all; fail within 15s
	// instead of hanging (get's client has no timeout by default).
	res := get(t, &http.Client{Timeout: 15 * time.Second}, proxyServer.URL+"/api/realtime", nil)
	reader := bufio.NewReader(res.Body)

	readLine := func(what string) string {
		t.Helper()
		done := make(chan struct{})
		var line string
		var readErr error
		go func() {
			line, readErr = reader.ReadString('\n')
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			// Buffered bytes do not error: they simply never arrive.
			t.Fatalf("%s: no SSE event within 5s (proxy buffered the stream)", what)
		}
		if readErr != nil {
			t.Fatalf("%s: %v", what, readErr)
		}
		return line
	}

	if line := readLine("first event"); line != "data: one\n" {
		t.Fatalf("first line = %q", line)
	}
	select {
	case <-first:
	default:
		// The upstream already flushed before we read; what matters is that we
		// received the line while the handler was still blocked on release.
	}
	close(release)
	if line := readLine("event separator"); line != "\n" {
		t.Fatalf("separator = %q", line)
	}
	if line := readLine("second event"); line != "data: two\n" {
		t.Fatalf("second line = %q", line)
	}
}

func TestWebsocketUpgradeTunnels(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "not an upgrade", http.StatusBadRequest)
			return
		}
		conn, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		key := r.Header.Get("Sec-WebSocket-Key")
		sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		accept := base64.StdEncoding.EncodeToString(sum[:])
		_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
		_ = rw.Flush()
		buf := make([]byte, 4)
		for {
			if _, err := io.ReadFull(rw, buf); err != nil {
				return
			}
			if _, err := rw.Write(buf); err != nil {
				return
			}
			_ = rw.Flush()
		}
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	addr := strings.TrimPrefix(proxyServer.URL, "http://")
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = fmt.Fprintf(conn, "GET /hmr HTTP/1.1\r\nHost: review.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(status, "101") {
		t.Fatalf("status line = %q", status)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	echo := make([]byte, 4)
	if _, err := io.ReadFull(br, echo); err != nil {
		t.Fatal(err)
	}
	if string(echo) != "ping" {
		t.Errorf("echo = %q", echo)
	}
}

func TestPartialContentNeverInjected(t *testing.T) {
	const doc = "<html><head></head><body>0123456789</body></html>"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		if r.Header.Get("Range") != "" {
			w.Header().Set("Content-Range", "bytes 0-9/47")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = io.WriteString(w, doc[:10])
			return
		}
		// A 200 that still carries Content-Range (some servers do) is a
		// partial representation too.
		w.Header().Set("Content-Range", "bytes 0-9/47")
		_, _ = io.WriteString(w, doc[:10])
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	for _, headers := range []map[string]string{{"Range": "bytes=0-9"}, nil} {
		res := get(t, http.DefaultClient, proxyServer.URL+"/", headers)
		body, _ := io.ReadAll(res.Body)
		if strings.Contains(string(body), injectScript) {
			t.Errorf("headers %v: partial body was injected: %q", headers, body)
		}
		if string(body) != doc[:10] {
			t.Errorf("headers %v: body = %q", headers, body)
		}
		if got := res.Header.Get("Content-Range"); got == "" {
			t.Errorf("headers %v: Content-Range was lost", headers)
		}
	}
}

func TestClientForwardedHeadersNeverReachUpstream(t *testing.T) {
	var (
		mu   sync.Mutex
		seen http.Header
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = r.Header.Clone()
		mu.Unlock()
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "ok")
	}))
	defer upstream.Close()
	proxyServer := newProxyTo(t, upstream.URL)
	defer proxyServer.Close()

	res := get(t, http.DefaultClient, proxyServer.URL+"/", map[string]string{
		"X-Forwarded-Proto": "https",
		"X-Forwarded-For":   "203.0.113.9",
		"X-Forwarded-Host":  "evil.example",
		"Forwarded":         "for=203.0.113.9;proto=https",
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", res.StatusCode)
	}
	mu.Lock()
	defer mu.Unlock()
	if got := seen.Get("X-Forwarded-Proto"); got != "http" {
		t.Errorf("X-Forwarded-Proto = %q, want this listener's http", got)
	}
	if got := seen.Get("X-Forwarded-For"); strings.Contains(got, "203.0.113.9") {
		t.Errorf("X-Forwarded-For = %q, the client value must be dropped", got)
	}
	if got := seen.Get("X-Forwarded-Host"); got != "review.test" {
		t.Errorf("X-Forwarded-Host = %q", got)
	}
	if got := seen.Get("Forwarded"); got != "" {
		t.Errorf("Forwarded = %q, must be dropped", got)
	}
}

func TestUpstreamTLSVerifyAndInsecure(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("tls ok"))
	}))
	defer upstream.Close()

	// verify (default) cannot validate the test certificate: 502.
	func() {
		target, _ := url.Parse(upstream.URL)
		h, err := New(Options{PocketBase: &routesPB{}, Upstream: target, Overlay: fstest.MapFS{}, Signin: fstest.MapFS{}})
		if err != nil {
			t.Fatal(err)
		}
		srv := httptest.NewServer(h)
		defer srv.Close()
		res := get(t, http.DefaultClient, srv.URL+"/", nil)
		if res.StatusCode != http.StatusBadGateway {
			t.Errorf("verify status = %d, want 502", res.StatusCode)
		}
	}()

	// insecure accepts it.
	target, _ := url.Parse(upstream.URL)
	h, err := New(Options{PocketBase: &routesPB{}, Upstream: target, InsecureTLS: true, Overlay: fstest.MapFS{}, Signin: fstest.MapFS{}})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	res := get(t, http.DefaultClient, srv.URL+"/", nil)
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK || string(body) != "tls ok" {
		t.Errorf("insecure: %d %q", res.StatusCode, body)
	}
}
