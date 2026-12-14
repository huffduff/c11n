package proxy

import (
	"regexp"
)

// allowRule is one PocketBase route reachable through /__c11n/pb.
//
// D6: the prefix used to be a whole-PocketBase proxy. It is now an allow-list
// derived from what the code actually calls. Each entry names its caller so a
// future route cannot be added "just in case" without a source.
type allowRule struct {
	methods []string
	pattern *regexp.Regexp
	source  string
}

// tokenMinting is verbatim from the Caddyfile's @token_minting path_regexp,
// matched against the prefix-stripped path. These routes mint bearer tokens
// and would defeat the httpOnly cookie if a script could POST to them.
var tokenMinting = regexp.MustCompile(`^/api/collections/[^/]+/(auth-refresh|auth-with-password|auth-with-otp|request-otp|request-password-reset|confirm-password-reset|request-email-change|confirm-email-change|impersonate/[^/]+|auth-with-oauth2|auth-methods|request-verification)/?$`)

var id = `[^/]+`

var allowList = []allowRule{
	{[]string{"GET"}, mustRe(`^/api/health/?$`), "e2e/specs/smoke.spec.ts:48 (proxy health check)"},

	// Overlay: the PocketBase backend in packages/overlay/src/lib/pocketbase/.
	// GET is the SSE stream; the SDK then POSTs the subscription list for the
	// connection's clientId (RealtimeService.sendSubscriptions). Without the
	// POST the stream connects (PB_CONNECT) but no collection ever fires.
	{[]string{"GET", "POST"}, mustRe(`^/api/realtime/?$`), "packages/overlay/src/lib/pocketbase/realtime.ts subscribe(), subscribePeople() — SSE + subscription POST via the JS SDK"},
	{[]string{"GET"}, mustRe(`^/api/c11n/me/?$`), "packages/overlay/src/lib/pocketbase/identity.ts me()"},
	{[]string{"POST"}, mustRe(`^/api/c11n/invite/?$`), "packages/overlay/src/lib/pocketbase/identity.ts invite()"},
	{[]string{"GET"}, mustRe(`^/api/c11n/members/?$`), "packages/overlay/src/lib/pocketbase/identity.ts listMembers()"},
	{[]string{"POST"}, mustRe(`^/api/c11n/members/` + id + `/revoke/?$`), "packages/overlay/src/lib/pocketbase/identity.ts revokeMember()"},
	{[]string{"POST"}, mustRe(`^/api/c11n/errors/?$`), "packages/overlay/src/lib/errors.ts:217 error beacon"},

	// The overlay's PocketBase collections (projects.ts idOf; threads.ts
	// list/create/update/delete for comments and replies).
	{[]string{"GET"}, mustRe(`^/api/collections/projects/records/?$`), "packages/overlay/src/lib/pocketbase/projects.ts idOf()"},
	{[]string{"GET", "POST"}, mustRe(`^/api/collections/comments/records/?$`), "packages/overlay/src/lib/pocketbase/threads.ts listComments(), createComment()"},
	{[]string{"PATCH", "DELETE"}, mustRe(`^/api/collections/comments/records/` + id + `/?$`), "packages/overlay/src/lib/pocketbase/threads.ts editComment(), setResolved(), deleteComment()"},
	{[]string{"GET", "POST"}, mustRe(`^/api/collections/replies/records/?$`), "packages/overlay/src/lib/pocketbase/threads.ts listReplies(), createReply()"},
	{[]string{"PATCH", "DELETE"}, mustRe(`^/api/collections/replies/records/` + id + `/?$`), "packages/overlay/src/lib/pocketbase/threads.ts editReply(), deleteReply()"},

	// The overlay's own name (the first-sign-in prompt and Edit name), which the
	// users update rule limits to your own record.
	{[]string{"PATCH"}, mustRe(`^/api/collections/users/records/` + id + `/?$`), "packages/overlay/src/lib/pocketbase/identity.ts updateMyName(); e2e/specs/identity.spec.ts profile update"},

	// Account/session surface exercised through the proxy by the e2e suite
	// (the binary replaces the e2e stack's Caddy; later tasks keep these
	// specs on this path).
	{[]string{"POST"}, mustRe(`^/api/collections/users/records/?$`), "e2e/specs/signup.spec.ts:34,53 and e2e/fixtures.ts createUser"},
	{[]string{"GET"}, mustRe(`^/api/c11n/session/?$`), "e2e/specs/identity.spec.ts:458 gate redirect through the proxy"},
}

// Allowed reports whether method+path (prefix already stripped) is on the
// list. A path is not reachable through the proxy unless it is here; methods
// are part of the entry so a read cannot be turned into a write.
func Allowed(method, path string) bool {
	for _, rule := range allowList {
		if !rule.pattern.MatchString(path) {
			continue
		}
		for _, m := range rule.methods {
			if m == method {
				return true
			}
		}
		return false
	}
	return false
}

// IsTokenMinting applies the Caddyfile's @token_minting rule.
func IsTokenMinting(path string) bool { return tokenMinting.MatchString(path) }

func mustRe(expr string) *regexp.Regexp { return regexp.MustCompile(expr) }
