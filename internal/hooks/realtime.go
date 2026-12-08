package hooks

import (
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pocketbase/pocketbase/apis"
	"github.com/pocketbase/pocketbase/core"

	"github.com/pocketbase/pocketbase/tools/subscriptions"
)

// c11n's own realtime topics, delivered over PocketBase's SSE stream next to
// the collection events:
//
//	c11n/presence  every member: who has an overlay open right now
//	c11n/members   owner/team: one roster row each time it changes
//
// PocketBase does not check custom topics at all (any client may subscribe to
// any name that is not a collection), so the subscribe hook below is their
// access control. A topic the caller may not hear is dropped from the list,
// not refused with the whole request: the SDK re-sends every subscription in
// one POST, so a team member demoted to client would otherwise lose the
// comment stream along with the roster on the next reconnect.
const (
	topicPrefix   = "c11n/"
	topicPresence = topicPrefix + "presence"
	topicMembers  = topicPrefix + "members"

	// presenceGrace keeps a user online across a page load and PocketBase's
	// 30-minute reconnect, both of which close the stream and open a new one.
	presenceGrace = 5 * time.Second

	// presenceClientKey marks a realtime client as counted, holding its user
	// id, so the connection's end knows whose presence to release.
	presenceClientKey = "c11nPresenceUser"
)

func (h *Hooks) registerRealtimeHooks(app core.App) {
	h.presence = newPresence(presenceGrace, func(s presenceSnapshot) {
		broadcast(app, topicPresence, s, nil)
	})

	app.OnRealtimeSubscribeRequest().BindFunc(func(e *core.RealtimeSubscribeRequestEvent) error {
		allowed := e.Subscriptions[:0:0]
		for _, sub := range e.Subscriptions {
			if mayHear(e.RequestEvent, topicOf(sub)) {
				allowed = append(allowed, sub)
			}
		}
		e.Subscriptions = allowed
		if err := e.Next(); err != nil {
			return err
		}
		h.syncPresence(e)
		return nil
	})

	// A record save of a user (a self-service rename, a superuser changing a
	// role) reaches the roster and the online list. Invite and revoke write
	// with targeted UPDATEs that fire no record hooks, so they broadcast
	// themselves.
	app.OnRecordAfterUpdateSuccess("users").BindFunc(func(e *core.RecordEvent) error {
		h.broadcastMember(e.App, e.Record)
		h.presence.update(presenceUser{
			ID:   e.Record.Id,
			Name: e.Record.GetString("name"),
			Role: e.Record.GetString("role"),
		})
		return e.Next()
	})

	// Next returns when the stream has closed (every path: the client went
	// away, a timeout, or a revoke/logout unregistering the client).
	app.OnRealtimeConnectRequest().BindFunc(func(e *core.RealtimeConnectRequestEvent) error {
		err := e.Next()
		if userID, ok := e.Client.Get(presenceClientKey).(string); ok {
			h.presence.leave(e.Client.Id(), userID)
		}
		return err
	})
}

// topicOf strips the SDK's `?options=` suffix from a subscription.
func topicOf(sub string) string { return strings.SplitN(sub, "?", 2)[0] }

// mayHear reports whether the caller may subscribe to topic. Collection
// topics are PocketBase's to check; a c11n topic needs a signed-in member
// (c11n/members: owner or team), and an unknown c11n topic is nobody's.
func mayHear(e *core.RequestEvent, topic string) bool {
	if !strings.HasPrefix(topic, topicPrefix) {
		return true
	}
	if topic != topicPresence && topic != topicMembers {
		return false
	}
	superuser, user := callerOf(e)
	if superuser {
		return true
	}
	if user == nil || user.GetBool("disabled") || user.GetString("role") == "" {
		return false
	}
	return topic != topicMembers || managesMembers(user.GetString("role"))
}

func managesMembers(role string) bool { return role == "owner" || role == "team" }

// syncPresence counts a client once it subscribes to c11n/presence, and stops
// counting it if a later subscription list drops the topic. The SDK re-sends
// the whole list on every change, so this runs often and must be idempotent.
func (h *Hooks) syncPresence(e *core.RealtimeSubscribeRequestEvent) {
	_, user := callerOf(e.RequestEvent)
	subscribed := len(e.Client.Subscriptions(topicPresence+"?")) > 0

	if counted, ok := e.Client.Get(presenceClientKey).(string); ok && (!subscribed || user == nil || user.Id != counted) {
		e.Client.Unset(presenceClientKey)
		h.presence.leave(e.Client.Id(), counted)
	}
	if !subscribed || user == nil {
		return
	}

	e.Client.Set(presenceClientKey, user.Id)
	snapshot, changed := h.presence.join(e.Client.Id(), presenceUser{
		ID:   user.Id,
		Name: user.GetString("name"),
		Role: user.GetString("role"),
	})
	if changed {
		h.presence.onChange(snapshot)
		return
	}
	// Nothing changed for anyone else (a second tab, a re-sent list), but this
	// client still needs the current state.
	if data, err := json.Marshal(snapshot); err == nil {
		send(e.Client, topicPresence, data)
	}
}

// broadcastMember tells owner/team subscribers about one roster row. The role
// is re-read per subscriber: a client's auth record is a snapshot from when
// it subscribed, and an owner may have demoted that member since.
func (h *Hooks) broadcastMember(app core.App, member *core.Record) {
	broadcast(app, topicMembers, map[string]any{"member": memberJSON(member)}, func(auth *core.Record) bool {
		fresh, err := app.FindRecordById("users", auth.Id)
		return err == nil && !fresh.GetBool("disabled") && managesMembers(fresh.GetString("role"))
	})
}

// broadcast sends payload to every client subscribed to topic. allow, when
// set, is asked about each authenticated subscriber; a guest never gets an
// allow-gated message.
func broadcast(app core.App, topic string, payload any, allow func(auth *core.Record) bool) {
	data, err := json.Marshal(payload)
	if err != nil {
		app.Logger().Error("c11n realtime: could not encode a message", "topic", topic, "error", err.Error())
		return
	}
	for _, client := range app.SubscriptionsBroker().Clients() {
		if allow != nil {
			auth, _ := client.Get(apis.RealtimeClientAuthKey).(*core.Record)
			if auth == nil || !allow(auth) {
				continue
			}
		}
		send(client, topic, data)
	}
}

// send delivers to each of the client's subscriptions for topic. The message
// name must be the subscription key as sent (options included): the SDK
// listens for exactly that event name. Sends are asynchronous, as PocketBase's
// own are, because the client channel is unbuffered; ordering is therefore not
// guaranteed, which is why presence snapshots carry a version.
func send(client subscriptions.Client, topic string, data []byte) {
	for sub := range client.Subscriptions(topic + "?") {
		msg := subscriptions.Message{Name: sub, Data: data}
		go client.Send(msg)
	}
}

// memberJSON is a roster row, as GET /api/c11n/members and c11n/members send
// it.
func memberJSON(u *core.Record) map[string]any {
	return map[string]any{
		"id":       u.Id,
		"email":    u.GetString("email"),
		"name":     u.GetString("name"),
		"role":     u.GetString("role"),
		"disabled": u.GetBool("disabled"),
	}
}

type presenceUser struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Role string `json:"role"`
}

// presenceSnapshot is the whole online list. Sending the full list each time
// makes a message idempotent; Version lets a client drop one that arrives
// after a newer one. It starts at the process start in Unix milliseconds, so it
// keeps increasing across a restart (the overlay reconnects and must not
// discard the new process's snapshots as stale), and stays below 2^53, where
// a JavaScript number is still exact.
type presenceSnapshot struct {
	Version uint64         `json:"version"`
	Users   []presenceUser `json:"users"`
}

type presenceEntry struct {
	user    presenceUser
	clients map[string]struct{}
	leave   *time.Timer
	// gen invalidates a leave timer that fired while a join was waiting on
	// the lock: only the timer of the current generation may remove the user.
	gen uint64
}

// presence is who has an overlay open, per user, across tabs and devices. It
// lives in memory: one process serves one site (ADR 0005, ADR 0011).
type presence struct {
	mu       sync.Mutex
	grace    time.Duration
	version  uint64
	users    map[string]*presenceEntry
	onChange func(presenceSnapshot)
}

func newPresence(grace time.Duration, onChange func(presenceSnapshot)) *presence {
	return &presence{
		grace:    grace,
		version:  uint64(time.Now().UnixMilli()),
		users:    map[string]*presenceEntry{},
		onChange: onChange,
	}
}

// join counts one client for u. changed reports whether the online list is
// different for everyone else (a new user, or a renamed one).
func (p *presence) join(clientID string, u presenceUser) (snapshot presenceSnapshot, changed bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := p.users[u.ID]
	if entry == nil {
		entry = &presenceEntry{user: u, clients: map[string]struct{}{}}
		p.users[u.ID] = entry
		changed = true
	} else if entry.user != u {
		entry.user = u
		changed = true
	}
	if entry.leave != nil {
		entry.leave.Stop()
		entry.leave = nil
		entry.gen++
	}
	entry.clients[clientID] = struct{}{}
	if changed {
		p.version++
	}
	return p.snapshotLocked(), changed
}

// leave releases one client. The user goes offline after the grace period
// unless another client joins first.
func (p *presence) leave(clientID, userID string) {
	p.mu.Lock()
	entry := p.users[userID]
	if entry == nil {
		p.mu.Unlock()
		return
	}
	if _, ok := entry.clients[clientID]; !ok {
		p.mu.Unlock()
		return
	}
	delete(entry.clients, clientID)
	if len(entry.clients) > 0 {
		p.mu.Unlock()
		return
	}
	if p.grace <= 0 {
		snapshot := p.removeLocked(userID)
		p.mu.Unlock()
		p.onChange(snapshot)
		return
	}
	entry.gen++
	gen := entry.gen
	entry.leave = time.AfterFunc(p.grace, func() { p.expire(userID, gen) })
	p.mu.Unlock()
}

func (p *presence) expire(userID string, gen uint64) {
	p.mu.Lock()
	entry := p.users[userID]
	if entry == nil || entry.gen != gen || len(entry.clients) > 0 {
		p.mu.Unlock()
		return
	}
	snapshot := p.removeLocked(userID)
	p.mu.Unlock()
	p.onChange(snapshot)
}

// update refreshes an online user's name and role; offline users are not
// added.
func (p *presence) update(u presenceUser) {
	p.mu.Lock()
	entry := p.users[u.ID]
	if entry == nil || entry.user == u {
		p.mu.Unlock()
		return
	}
	entry.user = u
	p.version++
	snapshot := p.snapshotLocked()
	p.mu.Unlock()
	p.onChange(snapshot)
}

// forget takes a user offline at once, without the grace period: revoke and
// logout end every session the user has, so no reconnect is coming.
func (p *presence) forget(userID string) {
	p.mu.Lock()
	if p.users[userID] == nil {
		p.mu.Unlock()
		return
	}
	snapshot := p.removeLocked(userID)
	p.mu.Unlock()
	p.onChange(snapshot)
}

func (p *presence) removeLocked(userID string) presenceSnapshot {
	if entry := p.users[userID]; entry != nil && entry.leave != nil {
		entry.leave.Stop()
	}
	delete(p.users, userID)
	p.version++
	return p.snapshotLocked()
}

func (p *presence) snapshotLocked() presenceSnapshot {
	users := make([]presenceUser, 0, len(p.users))
	for _, entry := range p.users {
		users = append(users, entry.user)
	}
	sort.Slice(users, func(i, j int) bool {
		if users[i].Name != users[j].Name {
			return users[i].Name < users[j].Name
		}
		return users[i].ID < users[j].ID
	})
	return presenceSnapshot{Version: p.version, Users: users}
}
