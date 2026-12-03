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
// The clause is appended to every non-null rule of `comments`, `replies` and
// `projects` (read, create, update AND delete): revocation is total. `users`
// itself is untouched — its rules already refuse a self-PATCH of `disabled`
// (1767000300) and there is no rule that lets a disabled account back in.
//
// The expression is `@request.auth.disabled != true`, not `= false`, so it is
// also satisfied for a record where the bool was never set (PocketBase stores
// unset bools as false, but the rule stays true either way).
//
// REVERSIBLE: `down` removes exactly this clause (all occurrences) from the
// same collections and leaves every other clause alone, so it cannot clobber
// the ADR 0008 role matrix it was appended to.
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
        if (value.includes('@request.auth.disabled != true')) continue
        collection[rule] = value + CLAUSE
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
        if (!value.includes(CLAUSE)) continue
        collection[rule] = value.split(CLAUSE).join('')
        changed = true
      }
      if (changed) app.save(collection)
    }
  }
)
