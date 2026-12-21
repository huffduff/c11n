package hooks

import "github.com/pocketbase/pocketbase/core"

// The JSON shapes c11n's own routes and realtime topics send. Each mirrors a
// type in packages/overlay/src/lib/types.ts field for field; TestWireShapes
// pins the key sets so the two cannot drift apart silently.

// person is types.ts Person: who wrote something, or who is online.
// (Collection responses carry the same three fields for an expanded author;
// the users enrich hook in records.go decides what else they may show.)
type person struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Role string `json:"role"`
}

// member is types.ts Member: a roster row, GET /api/c11n/members and the
// c11n/members topic. Every member sees it, email included (ADR 0008).
type member struct {
	ID       string `json:"id"`
	Email    string `json:"email"`
	Name     string `json:"name"`
	Role     string `json:"role"`
	Disabled bool   `json:"disabled"`
}

// me is types.ts Me, plus the session's renewal hint, which the overlay's
// backend consumes and does not keep (GET /api/c11n/me).
type me struct {
	ID            string `json:"id"`
	Email         string `json:"email"`
	Name          string `json:"name"`
	Role          string `json:"role"`
	NameConfirmed bool   `json:"nameConfirmed"`
	Renew         bool   `json:"renew"`
}

func personOf(u *core.Record) person {
	return person{ID: u.Id, Name: u.GetString("name"), Role: u.GetString("role")}
}

func memberOf(u *core.Record) member {
	return member{
		ID:       u.Id,
		Email:    u.GetString("email"),
		Name:     u.GetString("name"),
		Role:     u.GetString("role"),
		Disabled: u.GetBool("disabled"),
	}
}
