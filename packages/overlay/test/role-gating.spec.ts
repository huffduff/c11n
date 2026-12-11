import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { setBackend } from '../src/lib/backend'
import type { C11nBackend, CommentRec, Role } from '../src/lib/api'
import { canComment, canDelete, canResolve } from '../src/lib/permissions'
import { PROJECT } from '../src/lib/project'
import { useCommentsStore } from '../src/stores/comments'
import { useSessionStore } from '../src/stores/session'
import ThreadPopover from '../src/components/ThreadPopover.vue'
import Sidebar from '../src/components/Sidebar.vue'
import Toolbar from '../src/components/Toolbar.vue'
import { anchorMeta } from './anchor-meta'

/**
 * The overlay half of the ADR 0008 matrix (task 3.10). The backend enforces
 * every cell on its own (e2e/specs/permissions-matrix.spec.ts); these tests
 * pin what the UI offers, because a hidden button is the difference between a
 * 404 the reviewer caused and a 404 they read.
 */

function rec(overrides: Partial<CommentRec> = {}): CommentRec {
  return {
    id: 'c1',
    project: PROJECT,
    path: '/pricing',
    selector: '#alpha',
    anchorMeta: anchorMeta({ tag: 'div', text: 'Alpha section' }),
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
    createComment: vi.fn(),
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

describe('permissions helpers (ADR 0008)', () => {
  it('only the agent cannot open a top-level comment', () => {
    expect(canComment('owner')).toBe(true)
    expect(canComment('team')).toBe(true)
    expect(canComment('client')).toBe(true)
    expect(canComment('agent')).toBe(false)
    // An unknown role is no role: never assume a capability.
    expect(canComment(undefined)).toBe(false)
  })

  it('owner and team resolve any thread, a client only its own, an agent never', () => {
    for (const role of ['owner', 'team'] as Role[]) {
      expect(canResolve(role, false)).toBe(true)
      expect(canResolve(role, true)).toBe(true)
    }
    expect(canResolve('client', true)).toBe(true)
    expect(canResolve('client', false)).toBe(false)
    expect(canResolve('agent', true)).toBe(false)
    expect(canResolve('agent', false)).toBe(false)
    expect(canResolve(undefined, true)).toBe(false)
  })

  it('anyone may delete own content; deleting anyone else is the owner alone', () => {
    expect(canDelete('owner', false)).toBe(true)
    for (const role of ['team', 'client', 'agent'] as Role[]) {
      expect(canDelete(role, true)).toBe(true)
      expect(canDelete(role, false)).toBe(false)
    }
    expect(canDelete(undefined, true)).toBe(false)
  })
})

describe('overlay role gating', () => {
  let pinia: Pinia
  const mounted: VueWrapper[] = []

  beforeEach(() => {
    document.body.innerHTML = '<div id="alpha">Alpha section</div>'
    setActivePinia((pinia = createPinia()))
  })

  afterEach(() => {
    for (const w of mounted.splice(0)) w.unmount()
  })

  function signInAs(role: Role, id = 'me'): void {
    useSessionStore().me = { id, email: `${role}@c11n.test`, name: role, nameConfirmed: true, role }
  }

  async function mountPopover(comment: CommentRec, role: Role, id = 'me') {
    const backend = makeMockBackend()
    setBackend(backend)
    signInAs(role, id)
    const store = useCommentsStore()
    store.currentPath = comment.path
    store.items = [comment]
    store.openThread(comment.id)
    const wrapper = mount(ThreadPopover, { global: { plugins: [pinia] } })
    mounted.push(wrapper)
    await wrapper.vm.$nextTick()
    await Promise.resolve()
    await wrapper.vm.$nextTick()
    return { wrapper, store, backend }
  }

  it('hides the comment-mode toggle from the agent', () => {
    signInAs('agent')
    setBackend(makeMockBackend())
    const wrapper = mount(Toolbar, { global: { plugins: [pinia] } })
    mounted.push(wrapper)
    expect(wrapper.find('.c11n-mode-toggle').exists()).toBe(false)
    expect(wrapper.find('.c11n-sidebar-toggle').exists()).toBe(true)
  })

  it('a client gets no Resolve on a thread it did not author', async () => {
    const { wrapper } = await mountPopover(rec({ author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'client')
    expect(wrapper.find('.c11n-popover-resolve').exists()).toBe(false)
    expect(wrapper.find('.c11n-popover-reopen').exists()).toBe(false)
  })

  it('a client gets Resolve on its own thread', async () => {
    const { wrapper } = await mountPopover(rec({ author: { id: 'me', name: 'me', role: 'client' } }), 'client')
    expect(wrapper.find('.c11n-popover-resolve').exists()).toBe(true)
  })

  it('team gets Resolve on someone else’s thread', async () => {
    const { wrapper } = await mountPopover(rec({ author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'team')
    expect(wrapper.find('.c11n-popover-resolve').exists()).toBe(true)
  })

  it('the agent gets neither Resolve nor Reopen', async () => {
    const open = await mountPopover(rec({ author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'agent')
    expect(open.wrapper.find('.c11n-popover-resolve').exists()).toBe(false)
    const closed = await mountPopover(rec({ id: 'c2', author: { id: 'someone-else', name: 'someone-else', role: 'client' }, resolved: true }), 'agent')
    expect(closed.wrapper.find('.c11n-popover-reopen').exists()).toBe(false)
  })

  it('team can reopen a resolved thread', async () => {
    const { wrapper, backend, store } = await mountPopover(
      rec({ author: { id: 'someone-else', name: 'someone-else', role: 'client' }, resolved: true }),
      'team',
    )
    expect(wrapper.find('.c11n-popover-resolve').exists()).toBe(false)
    const reopen = wrapper.find('.c11n-popover-reopen')
    expect(reopen.exists()).toBe(true)
    await reopen.trigger('click')
    expect(backend.setResolved).toHaveBeenCalledWith('c1', false)
    expect(store.items[0].resolved).toBe(false)
  })

  it('the owner gets Delete on someone else’s comment and it deletes it', async () => {
    const { wrapper, backend, store } = await mountPopover(rec({ author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'owner')
    const del = wrapper.find('.c11n-popover-delete')
    expect(del.exists()).toBe(true)
    // Two-step: the first click arms, the second confirms (6.6).
    await del.trigger('click')
    expect(backend.deleteComment).not.toHaveBeenCalled()
    await wrapper.find('.c11n-popover-delete-confirm').trigger('click')
    expect(backend.deleteComment).toHaveBeenCalledWith('c1')
    expect(store.items).toHaveLength(0)
    expect(store.activeCommentId).toBeNull()
  })

  it('an author gets Delete on its own comment, a client does not on another’s', async () => {
    const own = await mountPopover(rec({ author: { id: 'me', name: 'me', role: 'client' } }), 'client')
    expect(own.wrapper.find('.c11n-popover-delete').exists()).toBe(true)

    const other = await mountPopover(rec({ id: 'c2', author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'client')
    expect(other.wrapper.find('.c11n-popover-delete').exists()).toBe(false)
  })

  it('Edit is the author alone — the owner can delete another’s but not edit it', async () => {
    const mine = await mountPopover(rec({ author: { id: 'me', name: 'me', role: 'client' } }), 'client')
    expect(mine.wrapper.find('.c11n-popover-edit').exists()).toBe(true)

    const owners = await mountPopover(rec({ id: 'c2', author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'owner')
    expect(owners.wrapper.find('.c11n-popover-edit').exists()).toBe(false)
    expect(owners.wrapper.find('.c11n-popover-delete').exists()).toBe(true)

    const others = await mountPopover(rec({ id: 'c3', author: { id: 'someone-else', name: 'someone-else', role: 'client' } }), 'client')
    expect(others.wrapper.find('.c11n-popover-edit').exists()).toBe(false)
  })

  it('editing own comment saves the body and the backend decides the badge', async () => {
    const { wrapper, backend, store } = await mountPopover(rec({ author: { id: 'me', name: 'me', role: 'client' } }), 'client')
    backend.editComment = vi.fn().mockResolvedValue({
      ...rec({ author: { id: 'me', name: 'me', role: 'client' } }),
      body: 'Cheaper than I thought',
      editedAt: '2026-12-02 10:00:00.000Z',
    })

    await wrapper.find('.c11n-popover-edit').trigger('click')
    const text = wrapper.find('.c11n-comment-edit-text')
    expect((text.element as HTMLTextAreaElement).value).toBe('Too expensive')
    await text.setValue('Cheaper than I thought')
    await wrapper.find('.c11n-comment-edit-save').trigger('click')
    // The click handler awaits the store action; let its microtasks drain.
    for (let i = 0; i < 5; i++) await Promise.resolve()
    await wrapper.vm.$nextTick()

    expect(backend.editComment).toHaveBeenCalledWith('c1', 'Cheaper than I thought')
    expect(store.items[0].body).toBe('Cheaper than I thought')
    expect(wrapper.find('.c11n-popover-body').text()).toBe('Cheaper than I thought')
    expect(wrapper.find('.c11n-edited').text()).toBe('(edited)')
  })

  it('Escape cancels an edit without saving', async () => {
    const { wrapper, backend } = await mountPopover(rec({ author: { id: 'me', name: 'me', role: 'client' } }), 'client')
    await wrapper.find('.c11n-popover-edit').trigger('click')
    await wrapper.find('.c11n-comment-edit-text').setValue('never mind')
    await wrapper.find('.c11n-comment-edit-text').trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('.c11n-comment-edit-text').exists()).toBe(false)
    expect(wrapper.find('.c11n-popover-body').text()).toBe('Too expensive')
    expect(backend.editComment).not.toHaveBeenCalled()
  })

  it('reply Edit/Delete exist only on your own reply, and deleting leaves the thread', async () => {
    const own = await mountPopover(rec({ author: { id: 'me', name: 'me', role: 'client' } }), 'client')
    // The mock thread's reply is Ana's (u2), not ours.
    expect(own.wrapper.find('.c11n-reply-edit').exists()).toBe(false)
    expect(own.wrapper.find('.c11n-reply-delete').exists()).toBe(false)

    const backend = makeMockBackend()
    backend.listReplies = vi.fn().mockResolvedValue([
      { id: 'r9', comment: 'c9', body: 'Agreed, way too much', author: { id: 'me', name: 'me', role: 'client' }, created: '2026-08-19 10:05:00' },
    ])
    setBackend(backend)
    signInAs('client')
    const store = useCommentsStore()
    store.currentPath = '/pricing'
    store.items = [rec({ id: 'c9', author: { id: 'someone-else', name: 'someone-else', role: 'client' } })]
    store.openThread('c9')
    const wrapper = mount(ThreadPopover, { global: { plugins: [pinia] } })
    mounted.push(wrapper)
    await wrapper.vm.$nextTick()
    await Promise.resolve()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.c11n-reply-edit').exists()).toBe(true)
    await wrapper.find('.c11n-reply-delete').trigger('click')
    await wrapper.find('.c11n-reply-delete-confirm').trigger('click')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(backend.deleteReply).toHaveBeenCalledWith('r9')
    expect(store.replies.get('c9')).toEqual([])
    // The thread (a comment by someone else) is still open and still there.
    expect(store.items).toHaveLength(1)
    expect(store.activeCommentId).toBe('c9')
  })

  it('team sees Reopen in the sidebar’s Resolved tab; a client on another’s thread does not', async () => {
    const resolved = rec({ id: 'r1', author: { id: 'someone-else', name: 'someone-else', role: 'client' }, resolved: true })
    const backend = makeMockBackend()
    setBackend(backend)
    signInAs('team')
    const store = useCommentsStore()
    store.currentPath = resolved.path
    store.sidebarComments = [resolved]
    const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    mounted.push(wrapper)
    await wrapper.findAll('.c11n-sidebar-tab')[1].trigger('click')
    const reopen = wrapper.find('.c11n-sidebar-reopen')
    expect(reopen.exists()).toBe(true)
    await reopen.trigger('click')
    expect(backend.setResolved).toHaveBeenCalledWith('r1', false)
    expect(store.sidebarComments[0].resolved).toBe(false)

    const clientBackend = makeMockBackend()
    setBackend(clientBackend)
    signInAs('client')
    const clientStore = useCommentsStore()
    clientStore.currentPath = resolved.path
    clientStore.sidebarComments = [{ ...resolved, id: 'r2' }]
    const clientSidebar = mount(Sidebar, { global: { plugins: [pinia] } })
    mounted.push(clientSidebar)
    await clientSidebar.findAll('.c11n-sidebar-tab')[1].trigger('click')
    expect(clientSidebar.find('.c11n-sidebar-reopen').exists()).toBe(false)
  })
})
