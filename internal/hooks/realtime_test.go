package hooks

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pocketbase/pocketbase/tools/subscriptions"
)

// TestUsersRedaction: once every member may view every user, a collection
// response must say exactly who someone is and nothing more, on every path a
// users record can take: a direct view, an expanded author, a realtime event.
// The key set is exact on purpose: a field added to users later fails here
// until someone decides whether it may be shown.
func TestUsersRedaction(t *testing.T) {
	v := newEnv(t, nil)
	bob, _ := v.user("bob@example.com", "client")
	_, clientTok := v.user("client@example.com", "client")
	_, teamTok := v.user("team@example.com", "team")
	_, ownerTok := v.user("owner@example.com", "owner")
	project := v.project()

	comment := v.do(req{method: "POST", path: "/api/collections/comments/records", auth: superuserAuth(v),
		body: commentJSON(project, bob.Id, "")})
	wantStatus(t, comment, 200)

	want := []string{"avatar", "collectionId", "collectionName", "created", "id", "name", "role", "updated"}
	for who, tok := range map[string]string{"client": clientTok, "team": teamTok, "owner": ownerTok} {
		view := v.do(req{method: "GET", path: "/api/collections/users/records/" + bob.Id, auth: tok})
		wantStatus(t, view, 200)
		wantKeys(t, who+" view", decode(t, view), want)

		list := v.do(req{method: "GET", path: "/api/collections/comments/records?expand=author", auth: tok})
		wantStatus(t, list, 200)
		items, _ := decode(t, list)["items"].([]any)
		if len(items) != 1 {
			t.Fatalf("%s: %d comments", who, len(items))
		}
		expand, _ := items[0].(map[string]any)["expand"].(map[string]any)
		author, _ := expand["author"].(map[string]any)
		if author == nil {
			t.Fatalf("%s: author not expanded: %v", who, items[0])
		}
		wantKeys(t, who+" expand", author, want)
	}

	// Listing users stays closed: the roster is /api/c11n/members.
	list := v.do(req{method: "GET", path: "/api/collections/users/records", auth: clientTok})
	wantStatus(t, list, 200)
	if items, _ := decode(t, list)["items"].([]any); len(items) != 1 {
		t.Errorf("a client listed %d users, want only itself", len(items))
	}

	// A superuser still sees everything.
	full := decode(t, v.do(req{method: "GET", path: "/api/collections/users/records/" + bob.Id, auth: superuserAuth(v)}))
	for _, k := range privateUserFields {
		if _, ok := full[k]; !ok {
			t.Errorf("superuser view lacks %q", k)
		}
	}

	// Realtime: a comment event with expand=author, as the overlay subscribes.
	rt := v.realtime(clientTok, `comments?options={"query":{"expand":"author"}}`)
	patch := v.do(req{method: "PATCH", path: "/api/collections/comments/records/" + decode(t, comment)["id"].(string),
		auth: superuserAuth(v), body: `{"resolved":true}`})
	wantStatus(t, patch, 200)
	event := rt.next(t, "comments")
	record, _ := event["record"].(map[string]any)
	expand, _ := record["expand"].(map[string]any)
	author, _ := expand["author"].(map[string]any)
	if author == nil {
		t.Fatalf("realtime author not expanded: %v", event)
	}
	wantKeys(t, "realtime expand", author, want)
}

// TestWireShapes pins what c11n's own routes and topics send to the overlay's
// types (packages/overlay/src/lib/types.ts): Person {id, name, role}, Member
// {id, email, name, role, disabled}, Me {id, email, name, role, nameConfirmed}
// plus the session's renew hint. A field changed on one side fails here.
func TestWireShapes(t *testing.T) {
	v := newEnv(t, nil)
	ownerRec, ownerTok := v.user("owner@example.com", "owner")
	_, _ = v.user("client@example.com", "client")

	meKeys := []string{"email", "id", "name", "nameConfirmed", "renew", "role"}
	wantKeys(t, "me", decode(t, v.do(req{method: "GET", path: "/api/c11n/me", auth: ownerTok})), meKeys)

	memberKeys := []string{"disabled", "email", "id", "name", "role"}
	roster := decode(t, v.do(req{method: "GET", path: "/api/c11n/members", auth: ownerTok}))
	items, _ := roster["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("members = %v", roster)
	}
	for _, item := range items {
		wantKeys(t, "members row", item.(map[string]any), memberKeys)
	}

	personKeys := []string{"id", "name", "role"}
	online := v.realtime(ownerTok, topicPresence, topicMembers)
	users, _ := online.next(t, topicPresence)["users"].([]any)
	if len(users) != 1 {
		t.Fatalf("presence users = %v", users)
	}
	wantKeys(t, "presence user", users[0].(map[string]any), personKeys)
	if users[0].(map[string]any)["role"] != "owner" {
		t.Errorf("presence role = %v", users[0])
	}

	// The pushed roster row is the same shape as the listed one.
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/invite", auth: ownerTok,
		body: `{"email":"new@example.com","role":"team"}`}), 200)
	pushed, _ := online.next(t, topicMembers)["member"].(map[string]any)
	wantKeys(t, "members push", pushed, memberKeys)

	// An expanded author is a Person too: the users enrich hook leaves the
	// three fields plus PocketBase's own bookkeeping, which the overlay ignores.
	comment := v.do(req{method: "POST", path: "/api/collections/comments/records?expand=author", auth: ownerTok,
		body: commentJSON(v.project(), ownerRec.Id, "")})
	wantStatus(t, comment, 200)
	author := decode(t, comment)["expand"].(map[string]any)["author"].(map[string]any)
	for _, k := range personKeys {
		if _, ok := author[k]; !ok {
			t.Errorf("expanded author lacks %q: %v", k, author)
		}
	}
}

func TestRealtimeTopicAccess(t *testing.T) {
	v := newEnv(t, nil)
	_, clientTok := v.user("client@example.com", "client")
	_, teamTok := v.user("team@example.com", "team")
	disabled, disabledTok := v.user("gone@example.com", "client")
	if _, err := v.app.DB().NewQuery("UPDATE users SET disabled = 1 WHERE id = '" + disabled.Id + "'").Execute(); err != nil {
		t.Fatal(err)
	}

	subs := []string{"comments", topicPresence, topicMembers, "c11n/nope"}
	cases := []struct {
		who  string
		tok  string
		want []string
	}{
		{"guest", "", []string{"comments"}},
		{"client", clientTok, []string{topicMembers, topicPresence, "comments"}},
		{"team", teamTok, []string{topicMembers, topicPresence, "comments"}},
		{"disabled", disabledTok, []string{"comments"}},
	}
	for _, c := range cases {
		rt := v.realtime(c.tok, subs...)
		got := make([]string, 0)
		for sub := range rt.client.Subscriptions() {
			got = append(got, sub)
		}
		sort.Strings(got)
		if strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("%s subscribed to %v, want %v", c.who, got, c.want)
		}
	}
}

func TestPresence(t *testing.T) {
	v := newEnv(t, nil)
	v.h.presence.grace = 50 * time.Millisecond
	ann, annTok := v.user("ann@example.com", "client")
	_, bobTok := v.user("bob@example.com", "team")

	// Ann's first tab sees herself; her second tab is not news for anyone.
	tab1 := v.realtime(annTok, topicPresence)
	wantOnline(t, tab1.next(t, topicPresence), ann.Id)
	tab2 := v.realtime(annTok, topicPresence)
	wantOnline(t, tab2.next(t, topicPresence), ann.Id)
	tab1.none(t, topicPresence)

	bob := v.realtime(bobTok, topicPresence)
	both := bob.next(t, topicPresence)
	if users, _ := both["users"].([]any); len(users) != 2 {
		t.Fatalf("bob sees %v", both)
	}
	tab1.next(t, topicPresence) // Ann hears Bob arrive.

	// One tab closing keeps Ann online; the last one takes her offline after
	// the grace period.
	tab1.close()
	bob.none(t, topicPresence)
	tab2.close()
	gone := bob.next(t, topicPresence)
	if users, _ := gone["users"].([]any); len(users) != 1 {
		t.Fatalf("after Ann left bob sees %v", gone)
	}
	if gone["version"].(float64) <= both["version"].(float64) {
		t.Error("version did not increase")
	}

	// A reload inside the grace period is not a leave.
	reload := v.realtime(annTok, topicPresence)
	reload.next(t, topicPresence)
	bob.next(t, topicPresence)
	reload.close()
	again := v.realtime(annTok, topicPresence)
	again.next(t, topicPresence)
	time.Sleep(3 * v.h.presence.grace)
	bob.none(t, topicPresence)
}

func TestMembersTopic(t *testing.T) {
	v := newEnv(t, nil)
	_, ownerTok := v.user("owner@example.com", "owner")
	clientRec, clientTok := v.user("client@example.com", "client")
	_, otherTok := v.user("other@example.com", "client")

	owner := v.realtime(ownerTok, topicMembers)
	client := v.realtime(otherTok, topicMembers, topicPresence)
	client.next(t, topicPresence)

	// Every member hears roster changes, a client included (ADR 0008).
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/invite", auth: ownerTok,
		body: `{"email":"new@example.com","role":"team"}`}), 200)
	for who, rt := range map[string]*rtClient{"owner": owner, "client": client} {
		invited := rt.next(t, topicMembers)["member"].(map[string]any)
		if invited["email"] != "new@example.com" || invited["role"] != "team" {
			t.Errorf("%s: invite broadcast %v", who, invited)
		}
	}

	clientSession := v.realtime(clientTok, topicPresence)
	clientSession.next(t, topicPresence)
	client.next(t, topicPresence) // the revokee arriving
	wantStatus(t, v.do(req{method: "POST", path: "/api/c11n/members/" + clientRec.Id + "/revoke", auth: ownerTok,
		headers: same, body: "{}"}), 200)
	revoked := owner.next(t, topicMembers)["member"].(map[string]any)
	if revoked["id"] != clientRec.Id || revoked["disabled"] != true {
		t.Errorf("revoke broadcast %v", revoked)
	}
	// Revoke takes the member offline at once, not after the grace period.
	if users, _ := client.next(t, topicPresence)["users"].([]any); len(users) != 1 {
		t.Errorf("revoked member still online: %v", users)
	}
	if revoked := client.next(t, topicMembers)["member"].(map[string]any); revoked["disabled"] != true {
		t.Errorf("client: revoke broadcast %v", revoked)
	}
}

func superuserAuth(v *env) string {
	v.t.Helper()
	if v.su == "" {
		v.su = v.superuser()
	}
	return v.su
}

func wantKeys(t *testing.T, what string, got map[string]any, want []string) {
	t.Helper()
	keys := make([]string, 0, len(got))
	for k := range got {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if strings.Join(keys, ",") != strings.Join(want, ",") {
		t.Errorf("%s keys = %v, want %v", what, keys, want)
	}
}

func wantOnline(t *testing.T, snapshot map[string]any, ids ...string) {
	t.Helper()
	users, _ := snapshot["users"].([]any)
	got := make([]string, 0, len(users))
	for _, u := range users {
		got = append(got, u.(map[string]any)["id"].(string))
	}
	sort.Strings(got)
	sort.Strings(ids)
	if strings.Join(got, ",") != strings.Join(ids, ",") {
		t.Errorf("online = %v, want %v", got, ids)
	}
}

// rtClient is one realtime connection, driven through PocketBase's real
// connect and subscribe handlers.
type rtClient struct {
	client subscriptions.Client
	mu     sync.Mutex
	msgs   []subscriptions.Message
	done   chan struct{}
	closed chan struct{}
}

// realtime opens an SSE connection as tok and subscribes to subs. The stream
// runs in a goroutine; messages are collected for next/none.
func (v *env) realtime(tok string, subs ...string) *rtClient {
	v.t.Helper()
	rt := &rtClient{done: make(chan struct{}), closed: make(chan struct{})}
	stream := httptest.NewRequest(http.MethodGet, "/api/realtime", nil)
	ctx, cancel := contextWithCancel(stream)
	stream = stream.WithContext(ctx)
	w := &sseRecorder{onMessage: rt.add}
	go func() {
		v.mux.ServeHTTP(w, stream)
		close(rt.closed)
	}()
	go func() { <-rt.done; cancel() }()
	v.t.Cleanup(rt.close)

	clientID := w.waitConnect(v.t)
	client, err := v.app.SubscriptionsBroker().ClientById(clientID)
	if err != nil {
		v.t.Fatal(err)
	}
	rt.client = client

	body, _ := json.Marshal(map[string]any{"clientId": clientID, "subscriptions": subs})
	rec := v.do(req{method: "POST", path: "/api/realtime", auth: tok, body: string(body)})
	wantStatus(v.t, rec, 204)
	return rt
}

func (rt *rtClient) add(m subscriptions.Message) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.msgs = append(rt.msgs, m)
}

func (rt *rtClient) take(topic string) (map[string]any, bool) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	for i, m := range rt.msgs {
		if topicOf(m.Name) == topic {
			rt.msgs = append(rt.msgs[:i], rt.msgs[i+1:]...)
			out := map[string]any{}
			_ = json.Unmarshal(m.Data, &out)
			return out, true
		}
	}
	return nil, false
}

// next waits for the next message on topic.
func (rt *rtClient) next(t *testing.T, topic string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if m, ok := rt.take(topic); ok {
			return m
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("no %s message", topic)
	return nil
}

// none asserts that no message on topic arrives for a short while.
func (rt *rtClient) none(t *testing.T, topic string) {
	t.Helper()
	time.Sleep(150 * time.Millisecond)
	if m, ok := rt.take(topic); ok {
		t.Fatalf("unexpected %s message: %v", topic, m)
	}
}

func contextWithCancel(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithCancel(r.Context())
}

// sseRecorder is a flushable ResponseWriter that parses the SSE stream as it
// is written: PB_CONNECT yields the client id, every other event goes to
// onMessage.
type sseRecorder struct {
	mu        sync.Mutex
	header    http.Header
	buf       bytes.Buffer
	clientID  string
	onMessage func(subscriptions.Message)
}

func (w *sseRecorder) Header() http.Header {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.header == nil {
		w.header = http.Header{}
	}
	return w.header
}

func (w *sseRecorder) WriteHeader(int) {}

func (w *sseRecorder) Flush() {}

func (w *sseRecorder) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf.Write(p)
	for {
		raw := w.buf.String()
		end := strings.Index(raw, "\n\n")
		if end < 0 {
			break
		}
		w.buf.Next(end + 2)
		var name, data string
		for _, line := range strings.Split(raw[:end], "\n") {
			switch {
			case strings.HasPrefix(line, "event:"):
				name = strings.TrimPrefix(line, "event:")
			case strings.HasPrefix(line, "data:"):
				data = strings.TrimPrefix(line, "data:")
			}
		}
		if name == "PB_CONNECT" {
			var connect struct{ ClientID string }
			_ = json.Unmarshal([]byte(data), &connect)
			w.clientID = connect.ClientID
			continue
		}
		w.onMessage(subscriptions.Message{Name: name, Data: []byte(data)})
	}
	return len(p), nil
}

func (w *sseRecorder) waitConnect(t *testing.T) string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		w.mu.Lock()
		id := w.clientID
		w.mu.Unlock()
		if id != "" {
			return id
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("no PB_CONNECT")
	return ""
}

func (rt *rtClient) close() {
	select {
	case <-rt.done:
	default:
		close(rt.done)
	}
	<-rt.closed
}
