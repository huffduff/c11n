package proxy

import (
	"net/http"
	"testing"
)

func TestStripSessionCookie(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"only", "c11n_session=secret", ""},
		{"first", "c11n_session=secret; a=1; b=2", "a=1; b=2"},
		{"middle", "a=1; c11n_session=secret; b=2", "a=1; b=2"},
		{"last", "a=1; b=2; c11n_session=secret", "a=1; b=2"},
		{"spaces", " c11n_session=secret ; a=1 ", "a=1"},
		{"multiple", "c11n_session=one; a=1; c11n_session=two", "a=1"},
		{"similar name kept", "not_c11n_session=1; c11n_session_x=2", "not_c11n_session=1; c11n_session_x=2"},
		{"value mention kept", "a=c11n_session=1", "a=c11n_session=1"},
		{"empty", "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{}
			if tc.in != "" {
				h.Set("Cookie", tc.in)
			}
			stripSessionCookie(h)
			if got := h.Get("Cookie"); got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
			if tc.want == "" && len(h.Values("Cookie")) != 0 {
				t.Errorf("empty result must delete the header, got %#v", h.Values("Cookie"))
			}
		})
	}
}

func TestStripSessionCookieAcrossHeaderLines(t *testing.T) {
	h := http.Header{"Cookie": {
		"a=1",
		"c11n_session=secret; b=2",
		"c=3; c11n_session=also",
	}}
	stripSessionCookie(h)
	got := h.Values("Cookie")
	want := []string{"a=1", "b=2", "c=3"}
	if len(got) != len(want) {
		t.Fatalf("Cookie lines = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("[%d] = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestStripSessionCookieDeletesOnlySessionLines(t *testing.T) {
	h := http.Header{"Cookie": {"c11n_session=one", " c11n_session=two "}}
	stripSessionCookie(h)
	if lines := h.Values("Cookie"); len(lines) != 0 {
		t.Fatalf("Cookie survived: %#v", lines)
	}
}

func TestRenameSessionSetCookies(t *testing.T) {
	h := http.Header{}
	h.Add("Set-Cookie", "c11n_session=evil; Path=/; HttpOnly")
	h.Add("Set-Cookie", " c11n_session=leading; Path=/")
	h.Add("Set-Cookie", "C11N_SESSION=upper")
	h.Add("Set-Cookie", "a=1; Path=/")
	h.Add("Set-Cookie", "x=c11n_session=2")

	renameSessionSetCookies(h)

	want := []string{
		"c11n_blocked=evil; Path=/; HttpOnly",
		"c11n_blocked=leading; Path=/",
		"c11n_blocked=upper",
		"a=1; Path=/",
		"x=c11n_session=2",
	}
	got := h.Values("Set-Cookie")
	if len(got) != len(want) {
		t.Fatalf("got %#v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("[%d] got %q want %q", i, got[i], want[i])
		}
	}
}

func TestRenameLeavesOtherHeadersAlone(t *testing.T) {
	h := http.Header{}
	h.Add("Set-Cookie", "a=1")
	if before := h.Values("Set-Cookie"); len(before) != 1 {
		t.Fatal(before)
	}
	renameSessionSetCookies(h)
	if got := h.Get("Set-Cookie"); got != "a=1" {
		t.Errorf("got %q", got)
	}
}

func TestIsHTML(t *testing.T) {
	for _, tc := range []struct {
		ct   string
		want bool
	}{
		{"text/html", true},
		{"text/html; charset=utf-8", true},
		{"TEXT/HTML", true},
		{" text/html ", true},
		{"application/xhtml+xml", false},
		{"application/json", false},
		{"", false},
		{"text/htmlx", false},
	} {
		if got := isHTML(tc.ct); got != tc.want {
			t.Errorf("isHTML(%q) = %v", tc.ct, got)
		}
	}
}

func TestIsTokenMinting(t *testing.T) {
	blocked := []string{
		"/api/collections/users/auth-refresh",
		"/api/collections/users/auth-refresh/",
		"/api/collections/users/impersonate/abc123",
		"/api/collections/anything/auth-methods",
	}
	for _, p := range blocked {
		if !IsTokenMinting(p) {
			t.Errorf("%s should be blocked", p)
		}
	}
	allowed := []string{
		"/api/collections/users/records",
		"/api/collections/users/records/abc",
		"/api/collections/users/auth-refresh/extra",
		"/api/collections/users",
		"/api/c11n/me",
	}
	for _, p := range allowed {
		if IsTokenMinting(p) {
			t.Errorf("%s should not be blocked", p)
		}
	}
}
