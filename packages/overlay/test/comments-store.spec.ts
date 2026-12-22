import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { setBackend } from '../src/lib/backend'
import type { C11nBackend, CommentRec, RealtimeHandlers, ReplyRec } from '../src/lib/api'
import type { Anchor } from '../src/lib/anchor'
import { PROJECT } from '../src/lib/project'
import { useCommentsStore } from '../src/stores/comments'
import { useSessionStore } from '../src/stores/session'
import { anchorMeta } from './anchor-meta'

const anchor: Anchor = {
  selector: '#hero',
  meta: anchorMeta({ tag: 'button', text: 'Buy now', rect: { x: 1, y: 2, width: 30, height: 40 } }),
}

function rec(overrides: Partial<CommentRec> = {}): CommentRec {
  return {
    id: 'c1',
    project: PROJECT,
    path: '/pricing',
    selector: '#hero',
    anchorMeta: anchor.meta,
    body: 'Too expensive',
    author: { id: 'u1', name: 'Tom', role: 'client' },
    resolved: false,
    created: '2026-08-19 10:00:00',
    updated: '2026-08-19 10:00:00',
    ...overrides,
  }
}

function makeMockBackend(overrides: Partial<C11nBackend> = {}): C11nBackend {
  return {
    invite: vi.fn(),
    updateMyName: vi.fn(),
    renew: vi.fn().mockResolvedValue(undefined),
    listMembers: vi.fn().mockResolvedValue([]),
    revokeMember: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn(),
    me: vi.fn().mockReturnValue(null),
    listComments: vi.fn().mockResolvedValue([]),
    createComment: vi.fn().mockResolvedValue(rec()),
    setResolved: vi.fn().mockResolvedValue(undefined),
    deleteComment: vi.fn().mockResolvedValue(undefined),
    editComment: vi.fn(),
    editReply: vi.fn(),
    deleteReply: vi.fn().mockResolvedValue(undefined),
    listReplies: vi.fn().mockResolvedValue([]),
    createReply: vi.fn(),
    subscribe: vi.fn().mockReturnValue(() => {}),
    subscribePeople: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  }
}

describe('useCommentsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('PROJECT is the seeded default slug', () => {
    expect(PROJECT).toBe('default')
  })

  describe('setPath', () => {
    it('sets currentPath and loads comments via backend.listComments(PROJECT, path)', async () => {
      const loaded = [rec(), rec({ id: 'c2', resolved: true })]
      const mock = makeMockBackend({ listComments: vi.fn().mockResolvedValue(loaded) })
      setBackend(mock)
      const store = useCommentsStore()

      await store.setPath('/pricing')

      expect(mock.listComments).toHaveBeenCalledWith(PROJECT, '/pricing')
      expect(store.currentPath).toBe('/pricing')
      expect(store.items).toEqual(loaded)
      expect(store.loading).toBe(false)
      expect(store.error).toBeNull()
    })

    it('replaces items when navigating to another path', async () => {
      const mock = makeMockBackend({
        listComments: vi
          .fn()
          .mockResolvedValueOnce([rec()])
          .mockResolvedValueOnce([rec({ id: 'c9', path: '/about' })]),
      })
      setBackend(mock)
      const store = useCommentsStore()

      await store.setPath('/pricing')
      await store.setPath('/about')

      expect(store.items.map((c) => c.id)).toEqual(['c9'])
      expect(store.currentPath).toBe('/about')
    })

    it('sets error and keeps going when the load fails', async () => {
      const mock = makeMockBackend({
        listComments: vi.fn().mockRejectedValue(new Error('boom')),
      })
      setBackend(mock)
      const store = useCommentsStore()

      await store.setPath('/pricing')

      expect(store.error).toBe('Could not load comments')
      expect(store.items).toEqual([])
      expect(store.loading).toBe(false)
    })
  })

  describe('pick mode + compose lifecycle', () => {
    it('enterPickMode/exitPickMode toggle mode', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      expect(store.mode).toBe('off')

      store.enterPickMode()
      expect(store.mode).toBe('pick')

      store.exitPickMode()
      expect(store.mode).toBe('off')
    })

    it('exitPickMode discards a pending anchor', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      store.enterPickMode()
      store.beginCompose(anchor)

      store.exitPickMode()

      expect(store.pendingAnchor).toBeNull()
      expect(store.mode).toBe('off')
    })

    it('beginCompose stores the anchor and stays in pick mode', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      store.enterPickMode()

      store.beginCompose(anchor)

      expect(store.pendingAnchor).toEqual(anchor)
      expect(store.mode).toBe('pick')
    })

    it('cancelCompose clears the anchor but keeps pick mode active', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      store.enterPickMode()
      store.beginCompose(anchor)

      store.cancelCompose()

      expect(store.pendingAnchor).toBeNull()
      expect(store.mode).toBe('pick')
    })
  })

  describe('saveComment', () => {
    it('builds the NewComment from PROJECT/path/anchor, appends result, clears pending, exits mode', async () => {
      const saved = rec({ id: 'c-new', body: 'Make it pop' })
      const mock = makeMockBackend({ createComment: vi.fn().mockResolvedValue(saved) })
      setBackend(mock)
      const store = useCommentsStore()
      await store.setPath('/pricing')
      store.enterPickMode()
      store.beginCompose(anchor)

      await store.saveComment('Make it pop')

      expect(mock.createComment).toHaveBeenCalledWith({
        project: PROJECT,
        path: '/pricing',
        selector: anchor.selector,
        anchorMeta: anchor.meta,
        body: 'Make it pop',
      })
      expect(store.items).toContainEqual(saved)
      expect(store.items.find((c) => c.id === 'c-new')?.seq).toBe(undefined)
      expect(store.pendingAnchor).toBeNull()
      expect(store.mode).toBe('off')
      expect(store.loading).toBe(false)
      expect(store.error).toBeNull()
    })

    it('failure sets error and keeps the pending anchor for retry', async () => {
      const mock = makeMockBackend({
        createComment: vi.fn().mockRejectedValue(new Error('nope')),
      })
      setBackend(mock)
      const store = useCommentsStore()
      await store.setPath('/pricing')
      store.enterPickMode()
      store.beginCompose(anchor)

      await store.saveComment('Make it pop')

      expect(store.error).toBe('Could not save comment')
      expect(store.pendingAnchor).toEqual(anchor)
      expect(store.mode).toBe('pick')
      expect(store.items).toEqual([])
      expect(store.loading).toBe(false)
    })

    it('is a no-op without a pending anchor', async () => {
      const mock = makeMockBackend()
      setBackend(mock)
      const store = useCommentsStore()

      await store.saveComment('orphan text')

      expect(mock.createComment).not.toHaveBeenCalled()
    })

    // B4: the realtime create echo can beat the HTTP response. Both paths
    // must agree on identity, or the pin (and the sidebar row) renders twice.
    it('keeps one item when the realtime echo lands before createComment resolves', async () => {
      const saved = rec({ id: 'c-new', body: 'Make it pop' })
      let handlers: RealtimeHandlers = {}
      const mock = makeMockBackend({
        subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
          handlers = h
          return () => {}
        }),
        createComment: vi.fn(async () => {
          handlers.onCommentCreate!(saved) // echo arrives first
          return saved
        }),
      })
      setBackend(mock)
      const store = useCommentsStore()
      store.startRealtime()
      await store.setPath('/pricing')
      store.enterPickMode()
      store.beginCompose(anchor)

      await store.saveComment('Make it pop')

      expect(store.items.filter((c) => c.id === 'c-new')).toHaveLength(1)
      expect(store.items.map((c) => c.id)).toEqual(['c-new'])
      expect(store.sidebarComments.filter((c) => c.id === 'c-new')).toHaveLength(1)
    })

    it('upserts the saved comment into the sidebar list by id', async () => {
      const saved = rec({ id: 'c-new', body: 'Make it pop' })
      setBackend(makeMockBackend({ createComment: vi.fn().mockResolvedValue(saved) }))
      const store = useCommentsStore()
      await store.setPath('/pricing')
      store.sidebarComments = [rec({ id: 'c-old' }), saved]
      store.enterPickMode()
      store.beginCompose(anchor)

      await store.saveComment('Make it pop')

      // Existing row updated in place, never appended a second time.
      expect(store.sidebarComments.map((c) => c.id)).toEqual(['c-old', 'c-new'])
    })
  })

  // The realtime echo and the HTTP create response are the same record, both
  // expanded (the stream subscribes with expand=author). Whichever lands
  // second is an update: one row, and the name stays.
  describe('author name across the echo/HTTP race', () => {
    const me = { id: 'u1', email: 'alice@example.com', name: 'Alice', nameConfirmed: true, role: 'client' as const }

    const replyRec = (overrides: Partial<ReplyRec> = {}): ReplyRec => ({
      id: 'r2',
      comment: 'c1',
      body: 'echo me',
      author: { id: 'u1', name: 'Alice', role: 'client' },
      created: '2026-08-19 10:05:00',
      ...overrides,
    })

    beforeEach(() => {
      useSessionStore().me = me
    })

    /** Save a comment while the realtime echo arrives before/after the write. */
    async function saveCommentWithEcho(order: 'echo-first' | 'http-first') {
      const saved = rec({ id: 'c-new', body: 'hi', author: { id: 'u1', name: 'Alice', role: 'client' } })
      let handlers: RealtimeHandlers = {}
      const mock = makeMockBackend({
        subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
          handlers = h
          return () => {}
        }),
        createComment: vi.fn(async () => {
          if (order === 'echo-first') handlers.onCommentCreate!(saved)
          return saved
        }),
      })
      setBackend(mock)
      const store = useCommentsStore()
      store.startRealtime()
      await store.setPath('/pricing')
      store.enterPickMode()
      store.beginCompose(anchor)

      await store.saveComment('hi')
      if (order === 'http-first') handlers.onCommentCreate!(saved)
      return store
    }

    /** Reply to a loaded thread while the realtime echo arrives before/after. */
    async function addReplyWithEcho(order: 'echo-first' | 'http-first') {
      const created = replyRec()
      let handlers: RealtimeHandlers = {}
      const mock = makeMockBackend({
        listReplies: vi.fn().mockResolvedValue([]),
        subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
          handlers = h
          return () => {}
        }),
        createReply: vi.fn(async () => {
          if (order === 'echo-first') handlers.onReplyCreate!(created)
          return created
        }),
      })
      setBackend(mock)
      const store = useCommentsStore()
      store.startRealtime()
      await store.loadReplies('c1')

      await store.addReply('c1', 'echo me')
      if (order === 'http-first') handlers.onReplyCreate!(created)
      return store
    }

    it('keeps the author name on a comment when the echo lands first', async () => {
      const store = await saveCommentWithEcho('echo-first')

      expect(store.items).toHaveLength(1)
      expect(store.items[0].author.name).toBe('Alice')
    })

    it('keeps the author name on a comment when the HTTP response lands first', async () => {
      const store = await saveCommentWithEcho('http-first')

      expect(store.items).toHaveLength(1)
      expect(store.items[0].author.name).toBe('Alice')
    })

    it('keeps the author name on a reply when the echo lands first', async () => {
      const store = await addReplyWithEcho('echo-first')

      expect(store.replies.get('c1')).toHaveLength(1)
      expect(store.replies.get('c1')![0].author.name).toBe('Alice')
    })

    it('keeps the author name on a reply when the HTTP response lands first', async () => {
      const store = await addReplyWithEcho('http-first')

      expect(store.replies.get('c1')).toHaveLength(1)
      expect(store.replies.get('c1')![0].author.name).toBe('Alice')
    })
  })

  // Review fix: a realtime `delete` can beat the create's HTTP response (e.g.
  // the author deleted it from another tab). Upserting that response blindly
  // resurrects a row that no longer exists server-side.
  describe('records deleted before the create response lands', () => {
    const replyRec = (overrides: Partial<ReplyRec> = {}): ReplyRec => ({
      id: 'r2',
      comment: 'c1',
      body: 'gone already',
      author: { id: 'u1', name: 'Tom', role: 'client' },
      created: '2026-08-19 10:05:00',
      ...overrides,
    })

    it('does not resurrect a comment whose delete echo arrived first', async () => {
      const saved = rec({ id: 'c-new', body: 'deleted meanwhile' })
      let handlers: RealtimeHandlers = {}
      setBackend(
        makeMockBackend({
          subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
            handlers = h
            return () => {}
          }),
          createComment: vi.fn(async () => {
            handlers.onCommentDelete!(saved) // delete arrives before the response
            return saved
          }),
        }),
      )
      const store = useCommentsStore()
      store.startRealtime()
      await store.setPath('/pricing')
      store.sidebarComments = []
      store.enterPickMode()
      store.beginCompose(anchor)

      await store.saveComment('deleted meanwhile')

      expect(store.items.map((c) => c.id)).toEqual([])
      expect(store.sidebarComments.map((c) => c.id)).toEqual([])
    })

    it('does not resurrect a reply whose delete echo arrived first', async () => {
      const created = replyRec()
      let handlers: RealtimeHandlers = {}
      setBackend(
        makeMockBackend({
          listReplies: vi.fn().mockResolvedValue([replyRec({ id: 'r1' })]),
          subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
            handlers = h
            return () => {}
          }),
          createReply: vi.fn(async () => {
            handlers.onReplyDelete!(created)
            return created
          }),
        }),
      )
      const store = useCommentsStore()
      store.startRealtime()
      await store.loadReplies('c1')

      await store.addReply('c1', 'gone already')

      expect(store.replies.get('c1')!.map((r) => r.id)).toEqual(['r1'])
    })

    it('ignores a late echo of an already-deleted record', async () => {
      let handlers: RealtimeHandlers = {}
      setBackend(
        makeMockBackend({
          subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
            handlers = h
            return () => {}
          }),
        }),
      )
      const store = useCommentsStore()
      store.startRealtime()

      handlers.onCommentCreate!(rec({ id: 'c-gone' }))
      handlers.onCommentDelete!(rec({ id: 'c-gone' }))
      expect(store.items.map((c) => c.id)).toEqual([])

      // The update/create of that id still in flight must not re-add it.
      handlers.onCommentUpdate!(rec({ id: 'c-gone', body: 'zombie' }))
      expect(store.items.map((c) => c.id)).toEqual([])
    })

    it('bounds the deleted-id set so a long session cannot grow it forever', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()

      for (let i = 0; i < 250; i++) store.rememberDeleted(`c-${i}`)

      expect(store.deletedIds.size).toBe(200)
      // Oldest evicted, newest kept.
      expect(store.deletedIds.has('c-0')).toBe(false)
      expect(store.deletedIds.has('c-249')).toBe(true)
    })
  })

  describe('getters', () => {
    it('keeps all items but splits unresolved/resolved for the current path', async () => {
      const loaded = [
        rec({ id: 'u-1' }),
        rec({ id: 'u-2' }),
        rec({ id: 'r-1', resolved: true }),
      ]
      setBackend(makeMockBackend({ listComments: vi.fn().mockResolvedValue(loaded) }))
      const store = useCommentsStore()
      await store.setPath('/pricing')

      expect(store.items).toHaveLength(3)
      expect(store.unresolvedForCurrentPath.map((c) => c.id)).toEqual(['u-1', 'u-2'])
      expect(store.resolvedForCurrentPath.map((c) => c.id)).toEqual(['r-1'])
      // forCurrentPath defaults to unresolved
      expect(store.forCurrentPath).toEqual(store.unresolvedForCurrentPath)
      expect(store.unresolvedCount).toBe(2)
    })

    it('ignores items from other paths', async () => {
      const loaded = [rec({ id: 'here' }), rec({ id: 'elsewhere', path: '/about' })]
      setBackend(makeMockBackend({ listComments: vi.fn().mockResolvedValue(loaded) }))
      const store = useCommentsStore()
      await store.setPath('/pricing')

      expect(store.unresolvedForCurrentPath.map((c) => c.id)).toEqual(['here'])
      expect(store.unresolvedCount).toBe(1)
    })

    it('unresolvedTotal counts unresolved across the project list and this page, once per id', async () => {
      setBackend(makeMockBackend({ listComments: vi.fn().mockResolvedValue([rec({ id: 'here' })]) }))
      const store = useCommentsStore()
      await store.setPath('/pricing')
      // Before the project list has loaded, the total is at least this page.
      expect(store.unresolvedTotal).toBe(1)

      store.sidebarComments = [
        rec({ id: 'here' }), // the same row as items: counted once
        rec({ id: 'away', path: '/about' }),
        rec({ id: 'done', path: '/about', resolved: true }),
      ]
      expect(store.unresolvedTotal).toBe(2)

      // A realtime create on another page reaches the total live.
      store.upsertFromRealtime(rec({ id: 'new', path: '/blog' }))
      expect(store.unresolvedTotal).toBe(3)
    })

    it('unresolvedTotal follows resolve on this page even before the project copy changes', async () => {
      const here = rec({ id: 'here' })
      setBackend(makeMockBackend({ listComments: vi.fn().mockResolvedValue([here]) }))
      const store = useCommentsStore()
      await store.setPath('/pricing')
      store.sidebarComments = [rec({ id: 'here' })]
      expect(store.unresolvedTotal).toBe(1)

      store.items[0].resolved = true
      // The page copy is the fresher one for this page's rows.
      expect(store.unresolvedTotal).toBe(0)
    })
  })

  describe('realtime helpers', () => {
    it('upsertFromRealtime inserts unknown records and replaces known ones', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()

      store.upsertFromRealtime(rec({ id: 'c1', seq: 1, body: 'v1' }))
      expect(store.items).toHaveLength(1)
      expect(store.items[0].seq).toBe(1)

      store.upsertFromRealtime(rec({ id: 'c1', seq: 1, body: 'v2' }))
      expect(store.items).toHaveLength(1)
      expect(store.items[0].body).toBe('v2')

      store.upsertFromRealtime(rec({ id: 'c2', seq: 2 }))
      expect(store.items.map((c) => c.id)).toEqual(['c1', 'c2'])
      expect(store.items[1].seq).toBe(2)
    })

    it('removeFromRealtime drops by id and tolerates unknown ids', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      store.upsertFromRealtime(rec({ id: 'c1' }))

      store.removeFromRealtime('missing')
      expect(store.items).toHaveLength(1)

      store.removeFromRealtime('c1')
      expect(store.items).toHaveLength(0)
    })
  })

  describe('sidebar state', () => {
    it('toggleSidebar flips sidebarOpen', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      expect(store.sidebarOpen).toBe(false)

      store.toggleSidebar()
      expect(store.sidebarOpen).toBe(true)

      store.toggleSidebar()
      expect(store.sidebarOpen).toBe(false)
    })

    it('loadSidebar fetches the project-wide list (no path argument)', async () => {
      const all = [rec({ id: 'c-here' }), rec({ id: 'c-away', path: '/about' })]
      const listComments = vi.fn().mockResolvedValue(all)
      setBackend(makeMockBackend({ listComments }))
      const store = useCommentsStore()

      await store.loadSidebar()

      expect(listComments).toHaveBeenCalledWith(PROJECT)
      expect(store.sidebarComments).toEqual(all)
      expect(store.sidebarLoading).toBe(false)
    })

    it('loadSidebar failure sets error and clears the loading flag', async () => {
      setBackend(makeMockBackend({ listComments: vi.fn().mockRejectedValue(new Error('boom')) }))
      const store = useCommentsStore()

      await store.loadSidebar()

      expect(store.error).toBe('Could not load comments')
      expect(store.sidebarLoading).toBe(false)
    })
  })

  describe('thread state', () => {
    it('openThread/closeThread set and clear activeCommentId', () => {
      setBackend(makeMockBackend())
      const store = useCommentsStore()
      expect(store.activeCommentId).toBeNull()

      store.openThread('c1')
      expect(store.activeCommentId).toBe('c1')

      store.closeThread()
      expect(store.activeCommentId).toBeNull()
    })
  })

  describe('loadReplies', () => {
    function replyRec(overrides: Partial<ReplyRec> = {}): ReplyRec {
      return {
        id: 'r1',
        comment: 'c1',
        body: 'Agreed',
        author: { id: 'u2', name: 'Ana', role: 'client' },
        created: '2026-08-19 10:05:00',
        ...overrides,
      }
    }

    it('fetches once and caches per comment', async () => {
      const listReplies = vi.fn().mockResolvedValue([replyRec()])
      setBackend(makeMockBackend({ listReplies }))
      const store = useCommentsStore()

      await store.loadReplies('c1')
      await store.loadReplies('c1')

      expect(listReplies).toHaveBeenCalledTimes(1)
      expect(listReplies).toHaveBeenCalledWith('c1')
      expect(store.replies.get('c1')).toEqual([replyRec()])
    })

    it('caches independently per comment id', async () => {
      const listReplies = vi
        .fn()
        .mockResolvedValueOnce([replyRec()])
        .mockResolvedValueOnce([replyRec({ id: 'r9', comment: 'c2' })])
      setBackend(makeMockBackend({ listReplies }))
      const store = useCommentsStore()

      await store.loadReplies('c1')
      await store.loadReplies('c2')

      expect(listReplies).toHaveBeenCalledTimes(2)
      expect(store.replies.get('c2')![0].id).toBe('r9')
    })

    it('addReply persists through the backend and appends to the cache', async () => {
      const created = replyRec({ id: 'r2', body: 'New reply' })
      const mock = makeMockBackend({
        listReplies: vi.fn().mockResolvedValue([replyRec()]),
        createReply: vi.fn().mockResolvedValue(created),
      })
      setBackend(mock)
      const store = useCommentsStore()
      await store.loadReplies('c1')

      await store.addReply('c1', 'New reply')

      expect(mock.createReply).toHaveBeenCalledWith('c1', 'New reply')
      expect(store.replies.get('c1')!.map((r) => r.id)).toEqual(['r1', 'r2'])
      expect(store.loading).toBe(false)
      expect(store.error).toBeNull()
    })

    it('addReply creates the cache entry when replies were never loaded', async () => {
      const created = replyRec({ id: 'r2' })
      setBackend(makeMockBackend({ createReply: vi.fn().mockResolvedValue(created) }))
      const store = useCommentsStore()

      await store.addReply('c1', 'first!')

      expect(store.replies.get('c1')).toEqual([created])
    })

    // B5: the realtime reply echo and the HTTP response are the same record.
    // Whichever lands second must be an update, not a second reply.
    it('keeps one reply when the realtime echo lands before createReply resolves', async () => {
      const created = replyRec({ id: 'r2', body: 'echo me' })
      let handlers: RealtimeHandlers = {}
      const mock = makeMockBackend({
        listReplies: vi.fn().mockResolvedValue([replyRec({ id: 'r1' })]),
        subscribe: vi.fn((_project: string, h: RealtimeHandlers) => {
          handlers = h
          return () => {}
        }),
        createReply: vi.fn(async () => {
          handlers.onReplyCreate!(created) // echo arrives first
          return created
        }),
      })
      setBackend(mock)
      const store = useCommentsStore()
      store.startRealtime()
      await store.loadReplies('c1')

      await store.addReply('c1', 'echo me')

      expect(store.replies.get('c1')!.map((r) => r.id)).toEqual(['r1', 'r2'])
    })

    it('replaces the cached replies array so consumers re-render reactively', async () => {
      const created = replyRec({ id: 'r2' })
      setBackend(makeMockBackend({ createReply: vi.fn().mockResolvedValue(created) }))
      const store = useCommentsStore()
      await store.loadReplies('c1')
      const before = store.replies.get('c1')

      await store.addReply('c1', 'echo me')

      expect(store.replies.get('c1')).not.toBe(before)
      expect(store.replies.get('c1')!.map((r) => r.id)).toEqual(['r2'])
    })

    it('addReply failure sets error and leaves the cache untouched', async () => {
      setBackend(
        makeMockBackend({
          listReplies: vi.fn().mockResolvedValue([replyRec()]),
          createReply: vi.fn().mockRejectedValue(new Error('nope')),
        }),
      )
      const store = useCommentsStore()
      await store.loadReplies('c1')

      await store.addReply('c1', 'doomed')

      expect(store.error).toBe('Could not save reply')
      expect(store.replies.get('c1')).toHaveLength(1)
      expect(store.loading).toBe(false)
    })
  })

  describe('resolve', () => {
    it('marks the item resolved in place via backend.setResolved(id, true)', async () => {
      const mock = makeMockBackend({
        listComments: vi.fn().mockResolvedValue([rec({ id: 'c1' }), rec({ id: 'c2' })]),
      })
      setBackend(mock)
      const store = useCommentsStore()
      await store.setPath('/pricing')

      await store.resolve('c1')

      expect(mock.setResolved).toHaveBeenCalledWith('c1', true)
      expect(store.items.find((c) => c.id === 'c1')!.resolved).toBe(true)
      expect(store.items.find((c) => c.id === 'c2')!.resolved).toBe(false)
      expect(store.unresolvedForCurrentPath.map((c) => c.id)).toEqual(['c2'])
    })

    it('closes the thread when the resolved comment was active', async () => {
      setBackend(makeMockBackend({ listComments: vi.fn().mockResolvedValue([rec()]) }))
      const store = useCommentsStore()
      await store.setPath('/pricing')
      store.openThread('c1')

      await store.resolve('c1')

      expect(store.activeCommentId).toBeNull()
    })

    it('failure sets error and leaves the item unresolved', async () => {
      setBackend(
        makeMockBackend({
          listComments: vi.fn().mockResolvedValue([rec()]),
          setResolved: vi.fn().mockRejectedValue(new Error('nope')),
        }),
      )
      const store = useCommentsStore()
      await store.setPath('/pricing')
      store.openThread('c1')

      await store.resolve('c1')

      expect(store.error).toBe('Could not resolve comment')
      expect(store.items[0].resolved).toBe(false)
      expect(store.activeCommentId).toBe('c1')
    })
  })

  // Review fixes (Task 10 REQUEST_CHANGES): async race + mid-compose nav.
  describe('setPath guards', () => {
    it('ignores out-of-order responses from rapid navigations', async () => {
      let resolveSlow!: (v: CommentRec[]) => void
      const slow = new Promise<CommentRec[]>((r) => (resolveSlow = r))
      const mock = makeMockBackend({
        listComments: vi
          .fn()
          .mockReturnValueOnce(slow) // /a — resolves late
          .mockResolvedValueOnce([rec({ id: 'c-b', path: '/b' })]), // /b — fast
      })
      setBackend(mock)
      const store = useCommentsStore()

      const first = store.setPath('/a')
      await store.setPath('/b')
      expect(store.items.map((c) => c.id)).toEqual(['c-b'])
      expect(store.loading).toBe(false)

      // The stale /a response lands after /b already settled — must be ignored.
      resolveSlow([rec({ id: 'c-a-stale', path: '/a' })])
      await first
      expect(store.currentPath).toBe('/b')
      expect(store.items.map((c) => c.id)).toEqual(['c-b'])
      expect(store.loading).toBe(false)
    })

    it('abandons a pending compose and open thread on navigation', async () => {
      const mock = makeMockBackend()
      setBackend(mock)
      const store = useCommentsStore()

      store.enterPickMode()
      store.beginCompose(anchor)
      store.openThread('c1')
      await store.setPath('/elsewhere')

      expect(store.pendingAnchor).toBeNull()
      expect(store.mode).toBe('off')
      expect(store.activeCommentId).toBeNull()
      // A save attempted after nav must be a no-op (no wrong-page comment).
      await store.saveComment('stale draft')
      expect(mock.createComment).not.toHaveBeenCalled()
    })
  })
})
