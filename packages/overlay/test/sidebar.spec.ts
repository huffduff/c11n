import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { setBackend } from '../src/lib/backend'
import type { C11nBackend, CommentRec, Role } from '../src/lib/api'
import { PROJECT } from '../src/lib/project'
import { useCommentsStore } from '../src/stores/comments'
import { useSessionStore } from '../src/stores/session'
import Sidebar from '../src/components/Sidebar.vue'

function rec(overrides: Partial<CommentRec> = {}): CommentRec {
  return {
    id: 'c1',
    project: PROJECT,
    path: '/pricing',
    selector: '#alpha',
    anchorMeta: { tag: 'div', text: 'Alpha section', rect: { x: 0, y: 0, width: 10, height: 10 } },
    body: 'Too expensive',
    author: 'u1',
    authorName: 'Tom',
    resolved: false,
    created: '2026-08-19 10:00:00',
    updated: '2026-08-19 10:00:00',
    ...overrides,
  }
}

function makeMockBackend(overrides: Partial<C11nBackend> = {}): C11nBackend {
  return {
    invite: vi.fn(),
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
    ...overrides,
  }
}

describe('Sidebar.vue', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    document.body.innerHTML = '<div id="alpha">Alpha section</div>'
    setActivePinia((pinia = createPinia()))
    setBackend(makeMockBackend())
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  function mountSidebar(sidebarComments: CommentRec[], currentPath = '/pricing') {
    const store = useCommentsStore()
    store.currentPath = currentPath
    store.sidebarOpen = true
    store.sidebarComments = sidebarComments
    wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    return { store, wrapper }
  }

  it('shows a loading state while the project-wide list is loading', () => {
    const { store, wrapper } = mountSidebar([])
    store.sidebarLoading = true

    return wrapper.vm.$nextTick().then(() => {
      expect(wrapper.find('.c11n-sidebar-loading').exists()).toBe(true)
      expect(wrapper.findAll('.c11n-sidebar-row')).toHaveLength(0)
    })
  })

  it('defaults to the Unresolved tab and filters out resolved comments', () => {
    const { wrapper } = mountSidebar([
      rec({ id: 'u-1', body: 'open one' }),
      rec({ id: 'r-1', body: 'done one', resolved: true }),
    ])

    const rows = wrapper.findAll('.c11n-sidebar-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('open one')
  })

  it('the Resolved tab shows only resolved comments', async () => {
    const { wrapper } = mountSidebar([
      rec({ id: 'u-1', body: 'open one' }),
      rec({ id: 'r-1', body: 'done one', resolved: true }),
    ])

    const tabs = wrapper.findAll('.c11n-sidebar-tab')
    expect(tabs).toHaveLength(2)
    await tabs[1].trigger('click')

    const rows = wrapper.findAll('.c11n-sidebar-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('done one')
    expect(tabs[1].attributes('aria-selected')).toBe('true')
  })

  it("groups by path with the current page first, labeled 'This page'", () => {
    // /about sorts before /pricing alphabetically — current page must still win.
    const { wrapper } = mountSidebar([
      rec({ id: 'c-about', path: '/about', body: 'about page note' }),
      rec({ id: 'c-here', path: '/pricing', body: 'pricing note' }),
    ])

    const labels = wrapper.findAll('.c11n-sidebar-group-label').map((n) => n.text())
    expect(labels).toEqual(['This page', '/about'])
    const groups = wrapper.findAll('.c11n-sidebar-group')
    expect(groups[0].text()).toContain('pricing note')
    expect(groups[1].text()).toContain('about page note')
  })

  it('renders author fallback, date, and truncates long bodies', () => {
    const longBody = 'x'.repeat(120)
    const { wrapper } = mountSidebar([
      rec({ id: 'c-long', body: longBody, authorName: undefined }),
    ])

    const row = wrapper.find('.c11n-sidebar-row')
    expect(row.find('.c11n-sidebar-row-body').text().length).toBeLessThanOrEqual(81)
    expect(row.find('.c11n-sidebar-row-author').text()).toBe('author')
    expect(row.find('.c11n-sidebar-row-date').text()).not.toBe('')
  })

  it('flags orphaned current-page comments, never rows from other paths', () => {
    const orphan = rec({ id: 'c-orphan', selector: '#gone', body: 'lost anchor' })
    const other = rec({ id: 'c-orphan', path: '/about', selector: '#gone', body: 'same id elsewhere' })
    const { store, wrapper } = mountSidebar([orphan, other])
    store.orphans = [orphan]

    return wrapper.vm.$nextTick().then(() => {
      const flags = wrapper.findAll('.c11n-orphan-flag')
      expect(flags).toHaveLength(1)
      expect(flags[0].text()).toContain('element not found')
      const groups = wrapper.findAll('.c11n-sidebar-group')
      expect(groups[0].find('.c11n-orphan-flag').exists()).toBe(true) // This page
      expect(groups[1].find('.c11n-orphan-flag').exists()).toBe(false) // /about
    })
  })

  it('clicking a same-page row opens the thread and flashes the element', async () => {
    const { store, wrapper } = mountSidebar([rec({ id: 'c-here' })])

    await wrapper.find('.c11n-sidebar-row').trigger('click')

    expect(store.activeCommentId).toBe('c-here')
    // ADR 0004: the flash is a ring inside the shadow root, not a write to
    // the reviewed element.
    const el = document.querySelector('#alpha')!
    expect(el.getAttribute('style')).toBeNull()
    expect(el.getAttribute('class')).toBeNull()
    const box = document.querySelector('.c11n-highlight') as HTMLElement | null
    expect(box).not.toBeNull()
    expect(box!.style.display).toBe('block')
  })

  it('renders seq number in sidebar row when present', () => {
    const { wrapper } = mountSidebar([rec({ id: 'c-seq', seq: 17, body: 'a sequenced comment' })])
    const seq = wrapper.find('.c11n-sidebar-row-seq')
    expect(seq.exists()).toBe(true)
    expect(seq.text()).toBe('#17')
  })

  // Review fix (Task 12 blocker), restated for the shadow-root flash: a rapid
  // double-click must never leave anything behind on the reviewed element, and
  // the ring must go away when the (restarted) timer ends.
  it('double-clicking a row leaves the element untouched and hides the ring', async () => {
    vi.useFakeTimers()
    try {
      const el = document.querySelector('#alpha') as HTMLElement
      el.style.outline = '1px dotted blue' // customer's own inline style
      const before = { style: el.getAttribute('style'), cls: el.getAttribute('class') }
      const { wrapper } = mountSidebar([rec({ id: 'c-here' })])

      const row = wrapper.find('.c11n-sidebar-row')
      await row.trigger('click')
      vi.advanceTimersByTime(400) // mid-flash
      await row.trigger('click') // second click while flash active

      const box = document.querySelector('.c11n-highlight') as HTMLElement
      expect(box.style.display).toBe('block')

      vi.advanceTimersByTime(5000) // all timers done
      expect(box.style.display).toBe('none')
      expect(el.getAttribute('style')).toBe(before.style)
      expect(el.getAttribute('class')).toBe(before.cls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clicking a row for another page does not open a thread (navigates instead)', async () => {
    const { store, wrapper } = mountSidebar([rec({ id: 'c-away', path: '/about' })])

    await wrapper.find('.c11n-sidebar-row').trigger('click')

    expect(store.activeCommentId).toBeNull()
  })

  it('the close button closes the sidebar', async () => {
    const { store, wrapper } = mountSidebar([])
    await wrapper.find('.c11n-sidebar-close').trigger('click')
    expect(store.sidebarOpen).toBe(false)
  })
})

/**
 * Invite section (task 3.9). The role matrix is ADR 0008's: team invites
 * clients only, owner invites team/client/owner, nobody invites agents by
 * hand. The server enforces it too; this is about not offering the request.
 */
describe('Sidebar.vue invite', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    setActivePinia((pinia = createPinia()))
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.unstubAllGlobals()
  })

  function mountAs(role: Role, overrides: Partial<C11nBackend> = {}) {
    const mock = makeMockBackend(overrides)
    setBackend(mock)
    useSessionStore().me = { id: 'u1', email: 'inviter@example.com', name: 'Inviter', role }
    wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    return { mock, wrapper }
  }

  function optionTexts(w: VueWrapper): string[] {
    return w.findAll('.c11n-invite-role option').map((o) => o.text())
  }

  it('a team user sees Invite and can only pick client', () => {
    const { wrapper } = mountAs('team')
    expect(wrapper.find('.c11n-invite').exists()).toBe(true)
    expect(optionTexts(wrapper)).toEqual(['client'])
  })

  it('an owner may invite team, client and owner — never agent', () => {
    const { wrapper } = mountAs('owner')
    expect(optionTexts(wrapper)).toEqual(['team', 'client', 'owner'])
    expect(optionTexts(wrapper)).not.toContain('agent')
  })

  it('a client user sees no Invite section', () => {
    const { wrapper } = mountAs('client')
    expect(wrapper.find('.c11n-invite').exists()).toBe(false)
  })

  it('an agent sees no Invite section either', () => {
    const { wrapper } = mountAs('agent')
    expect(wrapper.find('.c11n-invite').exists()).toBe(false)
  })

  it('creating an invite shows the returned link; Copy copies it', async () => {
    const link = 'http://127.0.0.1:18080/__c11n/auth/magic?t=abc'
    const { mock, wrapper } = mountAs('team', {
      invite: vi.fn().mockResolvedValue({ link, expiresAt: '2026-11-28T00:00:00.000Z' }),
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    await wrapper.find('.c11n-invite-email').setValue('client@example.com')
    await wrapper.find('.c11n-invite-form').trigger('submit')

    await vi.waitFor(() => expect(wrapper.find('.c11n-invite-link').exists()).toBe(true))
    expect(mock.invite).toHaveBeenCalledWith('client@example.com', 'client')
    expect((wrapper.find('.c11n-invite-link').element as HTMLInputElement).value).toBe(link)

    const copy = wrapper.find('.c11n-invite-copy')
    expect(copy.text()).toBe('Copy')
    await copy.trigger('click')
    expect(writeText).toHaveBeenCalledWith(link)
    await vi.waitFor(() => expect(wrapper.find('.c11n-invite-copy').text()).toBe('Copied'))
  })

  it('shows the server message when the invite is refused', async () => {
    const err = Object.assign(new Error('team members can only invite clients'), { status: 403 })
    const { wrapper } = mountAs('team', { invite: vi.fn().mockRejectedValue(err) })

    await wrapper.find('.c11n-invite-email').setValue('boss@example.com')
    await wrapper.find('.c11n-invite-form').trigger('submit')

    await vi.waitFor(() => expect(wrapper.find('.c11n-invite-error').exists()).toBe(true))
    expect(wrapper.find('.c11n-invite-error').text()).toContain('cannot invite that user')
    expect(wrapper.find('.c11n-invite-link').exists()).toBe(false)
  })
})

/**
 * Members and revoke (6.9). The button is offered only where ADR 0008 says the
 * request would pass: owner → team/client/agent, team → client, nobody →
 * owners or themselves. The API refuses the same cells (permissions-matrix
 * spec), so this is purely "do not offer a 403".
 */
describe('Sidebar.vue members', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  const members = [
    { id: 'u1', email: 'me@example.com', name: 'Me', role: 'owner' as Role, disabled: false },
    { id: 'u2', email: 'team@example.com', name: 'Team', role: 'team' as Role, disabled: false },
    { id: 'u3', email: 'client@example.com', name: 'Client', role: 'client' as Role, disabled: false },
    { id: 'u4', email: 'boss@example.com', name: 'Boss', role: 'owner' as Role, disabled: false },
    { id: 'u5', email: 'gone@example.com', name: 'Gone', role: 'client' as Role, disabled: true },
  ]

  beforeEach(() => {
    setActivePinia((pinia = createPinia()))
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  function mountAs(role: Role, overrides: Partial<C11nBackend> = {}, id = 'u1') {
    const mock = makeMockBackend({
      listMembers: vi.fn().mockResolvedValue(members),
      ...overrides,
    })
    setBackend(mock)
    useSessionStore().me = { id, email: 'me@example.com', name: 'Me', role }
    wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    return { mock, wrapper }
  }

  /** Emails whose row offers a Revoke button. */
  function revocable(w: VueWrapper): string[] {
    return w
      .findAll('.c11n-member')
      .filter((row) => row.find('.c11n-member-revoke').exists())
      .map((row) => row.attributes('data-member-email') ?? '')
  }

  it('an owner may revoke team and clients but never owners, themselves, or a revoked account', async () => {
    const { wrapper } = mountAs('owner')
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))

    expect(revocable(wrapper)).toEqual(['team@example.com', 'client@example.com'])
    // The revoked row is still listed, so a re-invite is discoverable.
    expect(wrapper.find('[data-member-email="gone@example.com"] .c11n-member-disabled-tag').text()).toBe(
      'revoked',
    )
  })

  it('a team member sees Revoke only on client rows', async () => {
    const { wrapper } = mountAs('team', {}, 'u2')
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))

    expect(revocable(wrapper)).toEqual(['client@example.com'])
  })

  it('a client or agent sees no Members panel and never asks for the list', async () => {
    for (const role of ['client', 'agent'] as Role[]) {
      const { mock, wrapper: w } = mountAs(role)
      await w.vm.$nextTick()
      expect(w.find('.c11n-members').exists()).toBe(false)
      expect(mock.listMembers).not.toHaveBeenCalled()
      w.unmount()
      wrapper = null
    }
  })

  it('revokes only after the second click, then reloads the list', async () => {
    const listMembers = vi.fn().mockResolvedValueOnce(members).mockResolvedValueOnce(
      members.map((m) => (m.id === 'u3' ? { ...m, disabled: true } : m)),
    )
    const revokeMember = vi.fn().mockResolvedValue(undefined)
    const { wrapper } = mountAs('owner', { listMembers, revokeMember })
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))

    const row = wrapper.find('[data-member-email="client@example.com"]')
    await row.find('.c11n-member-revoke').trigger('click')
    expect(revokeMember).not.toHaveBeenCalled()

    await row.find('.c11n-member-revoke-confirm').trigger('click')
    await vi.waitFor(() => expect(revokeMember).toHaveBeenCalledWith('u3'))
    await vi.waitFor(() => expect(listMembers).toHaveBeenCalledTimes(2))
    await vi.waitFor(() =>
      expect(
        wrapper.find('[data-member-email="client@example.com"] .c11n-member-disabled-tag').exists(),
      ).toBe(true),
    )
  })

  it('shows a clear message when the server refuses the revoke', async () => {
    const revokeMember = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('team members can only revoke clients'), { status: 403 }))
    const { wrapper } = mountAs('team', { revokeMember }, 'u2')
    await vi.waitFor(() => expect(wrapper.findAll('.c11n-member')).toHaveLength(5))

    const row = wrapper.find('[data-member-email="client@example.com"]')
    await row.find('.c11n-member-revoke').trigger('click')
    await row.find('.c11n-member-revoke-confirm').trigger('click')

    await vi.waitFor(() => expect(wrapper.find('.c11n-members-error').exists()).toBe(true))
    expect(wrapper.find('.c11n-members-error').text()).toContain('cannot revoke that member')
  })
})
