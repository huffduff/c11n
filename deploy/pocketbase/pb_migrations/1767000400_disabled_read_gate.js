/// <reference path="../pb_data/types.d.ts" />

// 6.9 round-3 — `disabled` closes the data plane, not just the session routes.
//
// Until now `disabled` was enforced in the hooks (claim, renew, /me, /session,
// and now invite/members/revoke). A deployment that ships migrations but not
// pb_hooks — scripts/check-rule-floor.mjs boots exactly that — still let a
// revoked account read and write every comment, reply and project with a token
// minted before the revoke. This migration puts the flag into the rules, which
// is the layer that survives a missing hooks dir.
//
// The clause is appended to every non-null, NON-EMPTY rule of `comments`,
// `replies` and `projects` (read, create, update AND delete): revocation is
// total. An empty string is PocketBase's "public" rule — it already allows
// everyone, so appending an auth clause would silently turn a deliberately
// public collection private. `users` itself is untouched — its rules already
// refuse a self-PATCH of `disabled` (1767000300) and there is no rule that
// lets a disabled account back in.
//
// The original rule is wrapped in parentheses before the clause is appended:
// `a || b` becomes `(a || b) && @request.auth.disabled != true`, so the gate
// binds to the whole original expression regardless of its operators. Simply
// concatenating gave `a || b && gate`, which — because `&&` binds tighter
// than `||` — would have left the `a` branch ungated.
//
// The expression is `@request.auth.disabled != true`, not `= false`, so it is
// also satisfied for a record where the bool was never set (PocketBase stores
// unset bools as false, but the rule stays true either way).
//
// REVERSIBLE, byte-identically: `up` always writes `(<previous>)` + CLAUSE, so
// `down` strips exactly that suffix and then the one wrapping paren pair,
// restoring the previous string character for character. It only touches rules
// that still end in this exact clause; every other clause (the ADR 0008 role
// matrix, 1766000100) is left alone.
const CLAUSE = ' && @request.auth.disabled != true'

const GATED = ['comments', 'replies', 'projects']
const RULES = ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule']

migrate(
  (app) => {
    for (const name of GATED) {
      const collection = app.findCollectionByNameOrId(name)
      let changed = false
      for (const rule of RULES) {
        const current = collection[rule]
        if (current === null || current === undefined) continue
        const value = String(current)
        if (!value) continue // "" is public access; never gate it
        if (value.includes('@request.auth.disabled != true')) continue
        collection[rule] = '(' + value + ')' + CLAUSE
        changed = true
      }
      if (changed) app.save(collection)
    }
  },
  (app) => {
    for (const name of GATED) {
      const collection = app.findCollectionByNameOrId(name)
      let changed = false
      for (const rule of RULES) {
        const current = collection[rule]
        if (current === null || current === undefined) continue
        const value = String(current)
        if (!value.endsWith(CLAUSE)) continue
        const wrapped = value.slice(0, value.length - CLAUSE.length)
        // Up wrapped the previous rule in exactly one paren pair. Anything
        // else did not come from this migration; leave it untouched.
        if (wrapped.length < 2 || wrapped.charAt(0) !== '(' || wrapped.charAt(wrapped.length - 1) !== ')') continue
        collection[rule] = wrapped.slice(1, -1)
        changed = true
      }
      if (changed) app.save(collection)
    }
  },
)
