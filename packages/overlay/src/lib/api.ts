import PocketBase, { BaseAuthStore } from 'pocketbase'
import { goToSignIn } from './signin'
import { reportOverlayError } from './errors'
import type {
  Comment,
  CommentRec,
  InviteResult,
  Me,
  Member,
  PeopleHandlers,
  Person,
  PresenceSnapshot,
  RealtimeHandlers,
  ReplyRec,
  Role,
} from './types'

export type {
  Comment,
  CommentRec,
  InviteResult,
  Me,
  Member,
  PeopleHandlers,
  Person,
  PresenceSnapshot,
  RealtimeHandlers,
  ReplyRec,
  Role,
}

/** c11n's own realtime topics (internal/hooks/realtime.go). */
const TOPIC_PRESENCE = 'c11n/presence'
const TOPIC_MEMBERS = 'c11n/members'

/**
 * Swappable data-access layer for the overlay. The UI only ever talks to
 * this interface; `createPocketBaseBackend` is the v1 implementation.
 * A later Go swap reimplements these methods + SSE behind `subscribe`.
 *
 * Identity is the proxy's, not the page's (ADR 0006): the backend never holds
 * a token, `me()` reads the session cookie through the proxy and `logout()`
 * clears that cookie before leaving for the sign-in page.
 */
export interface C11nBackend {
  /** The signed-in user, or null when the session cookie is gone/expired. */
  me(): Promise<Me | null>
  /** Clears the cookie (public route) and navigates to the sign-in page. */
  logout(): Promise<void>
  /**
   * Owner/team: mint a copy-link invite for `email` at `role`. `name` names a
   * NEW user (omitted: the server derives one); an existing user keeps theirs.
   */
  invite(email: string, role: Role, name?: string): Promise<InviteResult>
  /**
   * Set my display name and mark it confirmed. Resolves to the name as the
   * server stored it (trimmed, whitespace folded).
   */
  updateMyName(name: string): Promise<string>
  /**
   * Roll an ageing session onto a fresh full lifetime (6.9). `me()` calls it
   * when the server says the session is old; it never throws into the UI (a
   * failed renewal is just "try again on the next page load").
   */
  renew(): Promise<void>
  /** Owner/team: every member of the project, revoked ones included. */
  listMembers(): Promise<Member[]>
  /** Owner/team: end every session of one member and disable the account. */
  revokeMember(id: string): Promise<void>
  /**
   * Comments sorted by `created` asc. With `path`: the hot per-page query.
   * Without `path`: every comment in the project (sidebar listing) — any
   * replacement backend must honor both shapes.
   */
  listComments(project: string, path?: string): Promise<CommentRec[]>
  createComment(input: Comment): Promise<CommentRec>
  /** Author only (ADR 0008): rewrite the body. Everything else is immutable. */
  editComment(id: string, body: string): Promise<CommentRec>
  setResolved(id: string, resolved: boolean): Promise<void>
  /** Owner (any comment) or author (own). The rules answer the same question. */
  deleteComment(id: string): Promise<void>
  listReplies(commentId: string): Promise<ReplyRec[]>
  createReply(commentId: string, body: string): Promise<ReplyRec>
  /** Author only: rewrite a reply's body. */
  editReply(id: string, body: string): Promise<ReplyRec>
  /** Author only: delete a reply; the thread (and its other replies) stay. */
  deleteReply(id: string): Promise<void>
  subscribe(project: string, handlers: RealtimeHandlers): () => void
  /**
   * Who is online (every role) and, with `members`, roster changes (owner/team;
   * the server refuses the topic to anyone else).
   */
  subscribePeople(handlers: PeopleHandlers, options: { members: boolean }): () => void
}

// PocketBase records are loosely typed; this is the minimal shape we read.
type AnyRecord = { [key: string]: any }

export function createPocketBaseBackend(baseUrl = '/__c11n/pb'): C11nBackend {
  // An in-memory auth store on purpose: the SDK's default LocalAuthStore
  // persists a token in localStorage, which is exactly the exposure ADR 0006
  // removes. The SDK never authenticates here at all — the proxy turns the
  // httpOnly c11n_session cookie into Authorization for /__c11n/pb/*.
  const pb = new PocketBase(baseUrl, new BaseAuthStore())

  // The public identity routes live one level above the PocketBase mount
  // (`/__c11n/pb` -> `/__c11n`), so logout and renewal derive their base from
  // the same `baseUrl` as the other auth calls instead of hardcoding it.
  const identityBase = baseUrl.replace(/\/pb\/?$/, '')

  // Last successful `me()`. Writes need the author id, and the SDK has no
  // record to read it from — every request is authenticated by the proxy, not
  // by a token this page owns.
  let current: Me | null = null

  // The overlay deals in project *slugs* (`window.__C11N_PROJECT` → 'default'),
  // but PocketBase stores `comments.project` as a relation holding the project
  // *record id* — sending the slug fails validation (missing_rel_records).
  // Resolve slug → id lazily, once per slug, so the C11nBackend interface stays
  // slug-based (a future Go backend can accept slugs natively) and only this
  // implementation translates at the edge.
  const projectIdBySlug = new Map<string, Promise<string>>()
  const slugById = new Map<string, string>()

  function resolveProjectId(slug: string): Promise<string> {
    let pending = projectIdBySlug.get(slug)
    if (!pending) {
      pending = guard(() =>
        pb
          .collection('projects')
          .getFirstListItem(pb.filter('slug = {:slug}', { slug })),
      )
        .then((rec: AnyRecord) => {
          slugById.set(rec.id, slug)
          return rec.id as string
        })
        .catch((err: unknown) => {
          // Don't cache failures (e.g. lookup before login) — retry next call.
          projectIdBySlug.delete(slug)
          throw err
        })
      projectIdBySlug.set(slug, pending)
    }
    return pending
  }

  function mapMe(r: AnyRecord): Me {
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      nameConfirmed: r.nameConfirmed === true,
      role: (r.role as Role) ?? 'client',
    }
  }

  // M-4: a 401 from ANY request means the session cookie died — it expired, or
  // a sign-out in another tab rotated the user's tokenKey. Only `me()` used to
  // notice, so a write would throw while the UI still claimed the user was
  // signed in. Every SDK call goes through `guard`, which hands the user to
  // the sign-in page once and then lets the original error through.
  let redirecting = false
  /** Route a dead-session answer to the sign-in page, once. */
  function noteUnauthorized(status: number): void {
    if (redirecting || status !== 401) return
    redirecting = true
    current = null
    goToSignIn('expired')
  }

  async function guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (err) {
      const e = err as { status?: number; response?: { status?: number } } | null
      const status = e?.status ?? e?.response?.status ?? 0
      noteUnauthorized(status)
      // 6.8: overlay failures an operator can act on are server faults and
      // dead links, not a user's invalid input. 4xx stays out of the beacon.
      if (status === 0 || status >= 500) reportOverlayError(err, 'api.request')
      throw err
    }
  }

  /**
   * 6.9 sliding sessions. `me()` calls this when the server marks the session
   * stale; a failure is deliberately swallowed — the old token is still valid
   * until its own expiry, so the worst case is renewing on the next page load.
   */
  async function renewSession(): Promise<void> {
    try {
      // The public identity route (like logout): outside the gate, so a dead
      // session gets a JSON 401 here instead of a 302 to the sign-in page.
      const res = await fetch(`${identityBase}/auth/renew`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: '{}',
      })
      // A 401/403 here means the session died between /me and this call (a
      // revoke, or a logout in another tab): hand the user to the sign-in page
      // rather than let the UI keep claiming they are signed in.
      if (res.status === 401 || res.status === 403) noteUnauthorized(res.status)
    } catch (err) {
      console.warn('c11n: session renewal failed, will retry on the next load', err)
    }
  }

  /** One JSON POST to a c11n hook route, with the error shape the UI expects. */
  async function identityPost(path: string, body: unknown): Promise<void> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body ?? {}),
    })
    if (res.ok) return
    let message = ''
    try {
      const parsed = (await res.json()) as { message?: string }
      message = parsed.message ?? ''
    } catch {
      // not JSON: an error page
    }
    noteUnauthorized(res.status)
    const err = new Error(message || `Request failed (${res.status})`) as Error & { status?: number }
    err.status = res.status
    if (res.status >= 500) reportOverlayError(err, 'api.identity')
    throw err
  }

  /** A Person (id, name, role) from a users record or an online-list entry. */
  function mapPerson(r: AnyRecord): Person {
    return { id: r.id, name: r.name || r.id, role: (r.role as Role) ?? 'client' }
  }

  /**
   * The author, from the expanded relation. Every member may view every user
   * (name and role only; the server hides the rest), every user has a name,
   * and an author cannot be deleted while their comments exist (the relation
   * is required), so the expand is always there. Should it ever be missing,
   * the id is shown: identifiable, never a placeholder that hides who it was.
   */
  function mapAuthor(r: AnyRecord): Person {
    return mapPerson(r.expand?.author ?? { id: r.author })
  }

  function mapMember(r: AnyRecord): Member {
    return {
      id: r.id,
      email: r.email ?? '',
      name: r.name || r.email || '',
      role: (r.role as Role) ?? 'client',
      disabled: !!r.disabled,
    }
  }


  function mapComment(r: AnyRecord): CommentRec {
    return {
      id: r.id,
      seq: typeof r.seq === 'number' ? r.seq : undefined,
      // Stored as a record id; surface the slug the overlay knows when we
      // have it (resolved earlier in this session), else pass through as-is.
      project: slugById.get(r.project) ?? r.project,
      path: r.path,
      selector: r.selector,
      // PocketBase returns json fields parsed, and the server refuses a
      // comment whose anchorMeta is incomplete (internal/hooks/records.go).
      anchorMeta: r.anchorMeta,
      body: r.body,
      author: mapAuthor(r),
      resolved: !!r.resolved,
      created: r.created,
      updated: r.updated,
      editedAt: r.editedAt || undefined,
    }
  }

  function mapReply(r: AnyRecord): ReplyRec {
    return {
      id: r.id,
      comment: r.comment,
      body: r.body,
      author: mapAuthor(r),
      created: r.created,
      editedAt: r.editedAt || undefined,
    }
  }

  /** The session user, or throw — used by writes that inject `author`. */
  function requireAuth(): Me {
    if (!current) throw new Error('c11n: not signed in')
    return current
  }

  return {
    async me() {
      const res = await fetch(`${baseUrl}/api/c11n/me`, {
        headers: { Accept: 'application/json' },
        // Same origin, and the cookie is HttpOnly: the browser attaches it and
        // the proxy turns it into Authorization before PocketBase sees the request.
        credentials: 'same-origin',
      })
      if (res.status === 401) {
        current = null
        return null
      }
      if (!res.ok) throw new Error(`c11n: me failed (${res.status})`)
      const body = (await res.json()) as AnyRecord
      current = mapMe(body)
      // 6.9: the server decides whether this session is old enough to renew
      // (from the presented token's own exp). Doing it here means it happens
      // once per page load, before the overlay starts writing, and never for a
      // session the server has already rejected.
      if (body.renew === true) await renewSession()
      return current
    },

    async logout() {
      current = null
      pb.authStore.clear()
      try {
        await fetch(`${identityBase}/auth/logout`, { method: 'POST', credentials: 'same-origin' })
      } finally {
        // Leave even if clearing failed: staying on a page the gate will
        // reject on the next request is worse than one extra sign-in.
        location.assign('/__c11n/auth/?reason=signed-out')
      }
    },

    async invite(email, role, name) {
      const res = await fetch(`${baseUrl}/api/c11n/invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(name ? { email, role, name } : { email, role }),
      })
      const text = await res.text()
      let body: { link?: string; expiresAt?: string; message?: string } = {}
      try {
        body = text ? (JSON.parse(text) as typeof body) : {}
      } catch {
        // A non-JSON body is an error page, not an invite.
      }
      if (!res.ok) {
        // M-4: an invite with no session is the same dead-session answer as an
        // SDK call; route it the same way (once).
        noteUnauthorized(res.status)
        const err = new Error(body.message || `Invite failed (${res.status})`) as Error & {
          status?: number
        }
        err.status = res.status
        throw err
      }
      if (!body.link) throw new Error('Invite returned no link')
      return { link: body.link, expiresAt: body.expiresAt ?? '' }
    },

    async updateMyName(name) {
      const me = requireAuth()
      // The users update rule lets an account write its own record; the hooks
      // refuse every privileged field and normalise the name.
      const rec = await guard(() =>
        pb.collection('users').update(me.id, { name, nameConfirmed: true }),
      )
      current = { ...me, name: rec.name, nameConfirmed: true }
      return rec.name as string
    },

    renew() {
      return renewSession()
    },

    async listMembers() {
      const res = await fetch(`${baseUrl}/api/c11n/members`, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (res.status === 401) {
        noteUnauthorized(401)
        current = null
        throw Object.assign(new Error('Your session has ended'), { status: 401 })
      }
      if (!res.ok) {
        let message = ''
        try {
          message = ((await res.json()) as { message?: string }).message ?? ''
        } catch {
          // error page
        }
        throw Object.assign(new Error(message || `Could not load members (${res.status})`), {
          status: res.status,
        })
      }
      const body = (await res.json()) as { items?: AnyRecord[] }
      return (body.items ?? []).map(mapMember)
    },

    revokeMember(id: string) {
      return identityPost(`/api/c11n/members/${encodeURIComponent(id)}/revoke`, {})
    },

    async listComments(project, path) {
      const projectId = await resolveProjectId(project)
      // Path omitted → project-wide list (sidebar); provided → per-page load.
      const filter =
        path === undefined
          ? pb.filter('project = {:projectId}', { projectId })
          : pb.filter('project = {:projectId} && path = {:path}', { projectId, path })
      const records = await guard(() =>
        pb.collection('comments').getFullList({
          filter,
          sort: 'created',
          expand: 'author',
          // The SDK's automatic cancel key is method+path (query ignored), so
          // the per-page list and the project-wide sidebar list — same
          // collection, same path — abort each other whenever both are in
          // flight. On a remote link that is every page load with the sidebar
          // open: the page list died, `items` stayed empty, and the page kept
          // no pins and no thread popover until a reload. A key per query
          // keeps "ignore this stale answer" where it belongs: the store's
          // own path/sidebar tokens.
          requestKey: `c11n:comments:${path ?? '*'}`,
        }),
      )
      return records.map(mapComment)
    },

    async createComment(input) {
      const me = requireAuth()
      const projectId = await resolveProjectId(input.project)
      // Every write expands the author, like the lists and the realtime
      // stream, so every copy of a record the store holds carries the name.
      const rec = await guard(() =>
        pb
          .collection('comments')
          .create({ ...input, project: projectId, author: me.id }, { expand: 'author' }),
      )
      return mapComment(rec)
    },

    async setResolved(id, resolved) {
      await guard(() => pb.collection('comments').update(id, { resolved }))
    },

    async editComment(id, body) {
      const rec = await guard(() =>
        pb.collection('comments').update(id, { body }, { expand: 'author' }),
      )
      return mapComment(rec)
    },

    async deleteComment(id) {
      // The replies cascade server-side (the `replies.comment` relation is
      // cascadeDelete), so there is no second call to make here.
      await guard(() => pb.collection('comments').delete(id))
    },

    async listReplies(commentId) {
      const records = await guard(() =>
        pb.collection('replies').getFullList({
          filter: pb.filter('comment = {:commentId}', { commentId }),
          sort: 'created',
          expand: 'author',
          // Same collision as listComments: two threads opened in quick
          // succession share the collection path, and the SDK would cancel the
          // first thread's fetch — a thread opened before its replies landed
          // showed none of them.
          requestKey: `c11n:replies:${commentId}`,
        }),
      )
      return records.map(mapReply)
    },

    async createReply(commentId, body) {
      const me = requireAuth()
      const rec = await guard(() =>
        pb.collection('replies').create(
          {
            comment: commentId,
            body,
            author: me.id,
          },
          { expand: 'author' },
        ),
      )
      return mapReply(rec)
    },

    async editReply(id, body) {
      const rec = await guard(() =>
        pb.collection('replies').update(id, { body }, { expand: 'author' }),
      )
      return mapReply(rec)
    },

    async deleteReply(id) {
      await guard(() => pb.collection('replies').delete(id))
    },

    subscribe(project, handlers) {
      // Setup is async (slug → id lookup) but the interface returns a sync
      // unsubscribe; the cancelled flag closes the race where the caller
      // unsubscribes before the lookup lands.
      let cancelled = false

      // Replies carry no project field — the project lives on the parent
      // comment — so the subscription is scoped through the relation:
      // `comment.project = <id>`. PocketBase 0.40 applies realtime filters
      // server-side, including relation traversal (proved by
      // e2e/specs/realtime-scope.spec.ts: a reply in project Y never reaches
      // a project-X subscriber). Without it, every authenticated user would
      // receive every reply body on the server. The store still ignores
      // replies it has no comment for, which covers the moment between a
      // comment arriving and this filter being in effect.
      const onReply = (e: { action: string; record: AnyRecord }) => {
        const rec = mapReply(e.record)
        if (e.action === 'create') handlers.onReplyCreate?.(rec)
        else if (e.action === 'update') handlers.onReplyUpdate?.(rec)
        else if (e.action === 'delete') handlers.onReplyDelete?.(rec)
      }

      // subscribe() returns a promise; realtime setup failures shouldn't
      // crash the overlay, so log-and-continue.
      resolveProjectId(project)
        .then((projectId) => {
          if (cancelled) return

          const onComment = (e: { action: string; record: AnyRecord }) => {
            // Server-side filter already scopes to the project; keep a client-
            // side guard as belt-and-braces (records store the project id).
            if (e.record.project !== projectId) return
            const rec = mapComment(e.record)
            if (e.action === 'create') handlers.onCommentCreate?.(rec)
            else if (e.action === 'update') handlers.onCommentUpdate?.(rec)
            else if (e.action === 'delete') handlers.onCommentDelete?.(rec)
          }

          // expand=author: the server expands per subscriber, so a live event
          // carries the author's name exactly like a list response.
          pb.collection('comments')
            .subscribe('*', onComment, {
              filter: pb.filter('project = {:projectId}', { projectId }),
              expand: 'author',
            })
            .catch((err) => console.warn('c11n: comments subscribe failed', err))
          pb.collection('replies')
            .subscribe('*', onReply, {
              filter: pb.filter('comment.project = {:projectId}', { projectId }),
              expand: 'author',
            })
            .catch((err) => console.warn('c11n: replies subscribe failed', err))
        })
        .catch((err) => console.warn('c11n: project lookup failed, realtime disabled', err))

      return () => {
        cancelled = true
        pb.collection('comments').unsubscribe('*')
          .catch(() => { /* already disconnected */ })
        pb.collection('replies').unsubscribe('*')
          .catch(() => { /* already disconnected */ })
      }
    },

    subscribePeople(handlers, options) {
      // The server answers a presence subscription with the current list, and
      // re-sends the whole list on every change. Sends are asynchronous on the
      // server, so an older snapshot can arrive after a newer one: keep the
      // highest version.
      let latest = -1
      const onPresence = (data: AnyRecord) => {
        const version = typeof data.version === 'number' ? data.version : 0
        if (version < latest) return
        latest = version
        const users = Array.isArray(data.users) ? data.users.map(mapPerson) : []
        handlers.onPresence?.({ version, users })
      }
      const onMember = (data: AnyRecord) => {
        if (data.member) handlers.onMember?.(mapMember(data.member))
      }

      const unsubscribers: Promise<() => Promise<void>>[] = [
        pb.realtime.subscribe(TOPIC_PRESENCE, onPresence),
      ]
      if (options.members) unsubscribers.push(pb.realtime.subscribe(TOPIC_MEMBERS, onMember))
      for (const pending of unsubscribers) {
        pending.catch((err) => console.warn('c11n: people subscribe failed', err))
      }

      return () => {
        for (const pending of unsubscribers) {
          pending.then((unsubscribe) => unsubscribe()).catch(() => { /* already disconnected */ })
        }
      }
    },
  }
}
