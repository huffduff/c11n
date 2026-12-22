// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, storeToRefs, type Pinia } from 'pinia'

// The session store redirects on a 401; jsdom cannot navigate, so the redirect
// is a mock. The no-cookie path is covered by session.spec.ts.
vi.mock('../src/lib/signin', () => ({
  signInUrl: (reason: string) => `/__c11n/auth/?reason=${reason}`,
  goToSignIn: vi.fn(),
}))

import { setBackend } from '../src/lib/backend'
import type { C11nBackend, Me } from '../src/lib/api'
import type { CommentRec } from '../src/lib/types'
import { PROJECT } from '../src/lib/project'
import { useCommentsStore } from '../src/stores/comments'
import { useSessionStore } from '../src/stores/session'
import App from '../src/App.vue'
import { anchorMeta } from './anchor-meta'

const tom: Me = { id: 'u1', email: 'tom@hfdf.io', name: 'Tom', nameConfirmed: true, role: 'team' }

function makeMockBackend(overrides: Partial<C11nBackend> = {}): C11nBackend {
  return {
    me: vi.fn().mockResolvedValue(null),
    logout: vi.fn().mockResolvedValue(undefined),
    invite: vi.fn(),
    updateMyName: vi.fn(),
    renew: vi.fn().mockResolvedValue(undefined),
    listMembers: vi.fn().mockResolvedValue([]),
    revokeMember: vi.fn().mockResolvedValue(undefined),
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

describe('App.vue auth states', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    document.body.innerHTML = ''
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    // Unmount so App's watchers tear down picker/navigation listeners.
    wrapper?.unmount()
    wrapper = null
  })

  function mountApp() {
    wrapper = mount(App, { global: { plugins: [pinia] } })
    return wrapper
  }

  it('signed out (no cookie): renders no overlay UI at all', async () => {
    setBackend(makeMockBackend({ me: vi.fn().mockResolvedValue(null) }))
    const wrapper = mountApp()
    await vi.waitFor(() => expect(useSessionStore().loading).toBe(false))

    // No in-overlay sign-in chip or form: the gate already sent the browser to
    // the sign-in page (task 3.8), so this bundle should not exist in that case.
    expect(wrapper.find('.c11n-signin-chip').exists()).toBe(false)
    expect(wrapper.find('.c11n-login').exists()).toBe(false)
    expect(wrapper.find('.c11n-toolbar').exists()).toBe(false)
  })

  it('signed in: shows the toolbar with my avatar; Sign out is in its menu', async () => {
    setBackend(makeMockBackend({ me: vi.fn().mockResolvedValue(tom) }))
    const wrapper = mountApp()
    await vi.waitFor(() => expect(wrapper.find('.c11n-toolbar').exists()).toBe(true))

    expect(wrapper.find('.c11n-signin-chip').exists()).toBe(false)
    expect(wrapper.find('.c11n-self-toggle').attributes('aria-label')).toBe('Account: Tom')
    // A native popover the avatar toggles; the browser shows and hides it.
    expect(wrapper.find('.c11n-self-toggle').attributes('popovertarget')).toBe('c11n-self-menu')
    expect(wrapper.find('#c11n-self-menu[popover] .c11n-signout').exists()).toBe(true)
  })

  it('signed in: subscribes to presence and stops on unmount', async () => {
    const unsubscribe = vi.fn()
    const mock = makeMockBackend({
      me: vi.fn().mockResolvedValue(tom),
      subscribePeople: vi.fn().mockReturnValue(unsubscribe),
    })
    setBackend(mock)
    const wrapper = mountApp()
    await vi.waitFor(() => expect(wrapper.find('.c11n-toolbar').exists()).toBe(true))
    expect(mock.subscribePeople).toHaveBeenCalledWith(expect.any(Object))
    wrapper.unmount()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('sign out clears the cookie through the backend and drops the toolbar', async () => {
    const mock = makeMockBackend({ me: vi.fn().mockResolvedValue(tom) })
    setBackend(mock)
    const wrapper = mountApp()
    await vi.waitFor(() => expect(wrapper.find('.c11n-toolbar').exists()).toBe(true))

    await wrapper.find('.c11n-self-toggle').trigger('click')
    await wrapper.find('.c11n-signout').trigger('click')

    expect(mock.logout).toHaveBeenCalled()
    await vi.waitFor(() => expect(wrapper.find('.c11n-toolbar').exists()).toBe(false))
    expect(wrapper.find('.c11n-signin-chip').exists()).toBe(false)
  })
})

describe('App.vue comment mode integration', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    document.body.innerHTML = ''
    document.body.removeAttribute('style')
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  async function mountAuthed(overrides: Partial<C11nBackend> = {}) {
    const mock = makeMockBackend({ me: vi.fn().mockResolvedValue(tom), ...overrides })
    setBackend(mock)
    wrapper = mount(App, { global: { plugins: [pinia] } })
    // init() is async now: wait for the authed render before asserting.
    await vi.waitFor(() => expect(wrapper!.find('.c11n-toolbar').exists()).toBe(true))
    await nextTick()
    return { mock, wrapper }
  }

  /** jsdom has no layout or hit-test: point elementsFromPoint at one element. */
  function stubHitTest(el: Element) {
    ;(document as unknown as { elementsFromPoint: unknown }).elementsFromPoint = () => [el, document.body]
  }

  function clickLayer(x = 10, y = 10) {
    const layer = document.querySelector('.c11n-capture-layer') as HTMLElement
    expect(layer).not.toBeNull()
    layer.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }),
    )
  }

  it('loads comments for the current page on mount when authed', async () => {
    const { mock } = await mountAuthed()

    expect(mock.listComments).toHaveBeenCalledWith(PROJECT, '/')
    const comments = useCommentsStore()
    expect(comments.currentPath).toBe('/')
  })

  it('toggle enters comment mode with a capture layer, not a body cursor', async () => {
    const { wrapper } = await mountAuthed()
    const comments = useCommentsStore()

    // Browse mode is the default: nothing covering the app.
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull()

    await wrapper.find('.c11n-mode-toggle').trigger('click')

    expect(comments.mode).toBe('pick')
    expect(document.querySelector('.c11n-capture-layer')).not.toBeNull()
    expect(document.querySelector('.c11n-capture-layer')!.getAttribute('aria-hidden')).toBe('true')
    const banner = document.querySelector('.c11n-mode-banner')
    expect(banner?.getAttribute('role')).toBe('status')
    expect(banner?.textContent).toContain('Comment mode')
    // ADR 0004: the cursor is the layer's, never written to the reviewed body.
    expect(document.body.style.cursor).toBe('')
    expect(document.body.getAttribute('style')).toBeNull()

    await wrapper.find('.c11n-mode-toggle').trigger('click')
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull()
    expect(document.body.getAttribute('style')).toBeNull()
  })

  it('clicking a page element on the capture layer anchors it and opens the composer', async () => {
    const { wrapper } = await mountAuthed()
    const comments = useCommentsStore()
    const target = document.createElement('button')
    target.id = 'hero-btn'
    target.textContent = 'Buy now'
    document.body.appendChild(target)

    await wrapper.find('.c11n-mode-toggle').trigger('click')
    stubHitTest(target)
    clickLayer()
    await nextTick()

    expect(comments.pendingAnchor?.selector).toBe('#hero-btn')
    expect(wrapper.find('.c11n-composer').exists()).toBe(true)
  })

  it('`c` enters comment mode and `Esc` leaves it', async () => {
    const { wrapper } = await mountAuthed()
    const comments = useCommentsStore()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }))
    await nextTick()
    expect(comments.mode).toBe('pick')
    expect(document.querySelector('.c11n-capture-layer')).not.toBeNull()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull()
    expect(wrapper.find('.c11n-toolbar').exists()).toBe(true)
  })

  it('with the composer open, `Esc` is its Cancel: it stays in comment mode; a second `Esc` exits', async () => {
    const { wrapper } = await mountAuthed()
    const comments = useCommentsStore()

    const target = document.createElement('button')
    target.id = 'hero-btn'
    document.body.appendChild(target)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }))
    await nextTick()
    expect(comments.mode).toBe('pick')

    stubHitTest(target)
    clickLayer()
    await nextTick()
    expect(comments.pendingAnchor).not.toBeNull()
    expect(wrapper.find('.c11n-composer').exists()).toBe(true)

    const firstEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    window.dispatchEvent(firstEsc)
    await nextTick()
    // The draft is gone, the mode and its layer are not.
    expect(comments.pendingAnchor).toBeNull()
    expect(comments.mode).toBe('pick')
    expect(document.querySelector('.c11n-capture-layer')).not.toBeNull()
    expect(wrapper.find('.c11n-composer').exists()).toBe(false)
    expect(firstEsc.defaultPrevented).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await nextTick()
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull()
  })

  it('`c` typed in an app text input types normally and does not enter comment mode', async () => {
    const { wrapper } = await mountAuthed()
    const comments = useCommentsStore()
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()

    const ev = new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true })
    input.dispatchEvent(ev)

    expect(ev.defaultPrevented).toBe(false)
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull()
    expect(wrapper.find('.c11n-toolbar').exists()).toBe(true)
  })

  it('saving from the composer persists through the backend and closes it', async () => {
    const saved = {
      id: 'c-new',
      project: PROJECT,
      path: '/',
      selector: '#hero-btn',
      anchorMeta: anchorMeta(),
      body: 'Make it pop',
      author: tom.id,
      resolved: false,
      created: 'now',
      updated: 'now',
    }
    const { mock, wrapper } = await mountAuthed({
      createComment: vi.fn().mockResolvedValue(saved),
    })
    const target = document.createElement('button')
    target.id = 'hero-btn'
    document.body.appendChild(target)

    await wrapper.find('.c11n-mode-toggle').trigger('click')
    stubHitTest(target)
    clickLayer()
    await nextTick()

    await wrapper.find('.c11n-composer textarea').setValue('Make it pop')
    await wrapper.find('.c11n-composer-save').trigger('click')
    await vi.waitFor(() => {
      expect(wrapper.find('.c11n-composer').exists()).toBe(false)
    })

    expect(mock.createComment).toHaveBeenCalledWith({
      project: PROJECT,
      path: '/',
      selector: '#hero-btn',
      anchorMeta: expect.objectContaining({ tag: 'button' }),
      body: 'Make it pop',
    })
    const comments = useCommentsStore()
    expect(comments.items).toContainEqual(saved)
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull() // layer torn down after save
  })

  it('with the People dialog open, `c` does not start comment mode', async () => {
    await mountAuthed()
    const comments = useCommentsStore()
    const { usePeopleStore } = await import('../src/stores/people')
    usePeopleStore().openDialog()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }))
    await nextTick()
    expect(comments.mode).toBe('off')
  })

  it('the comment-list pill shows two 0 halves with no comments, and the counts are part of the button', async () => {
    const { wrapper } = await mountAuthed()
    const pill = wrapper.find('.c11n-sidebar-toggle')
    const badge = pill.find('.c11n-badge')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).not.toContain('|')
    expect(badge.find('.c11n-badge-page').text()).toBe('0')
    expect(badge.find('.c11n-badge-total').text()).toBe('0')
    expect(badge.find('.c11n-badge-page').classes()).toContain('c11n-badge-zero')
    expect(badge.find('.c11n-badge-total').classes()).toContain('c11n-badge-zero')
    expect(pill.attributes('aria-label')).toBe(
      'Show comment list (0 unresolved on this page, 0 in total)',
    )

    // Clicking the count itself opens the list: it is inside the button.
    await badge.trigger('click')
    await nextTick()
    expect(wrapper.find('.c11n-sidebar').exists()).toBe(true)
  })

  it('the pill shows this page | the project total, unresolved only, loaded at sign-in', async () => {
    const rec = (id: string, path: string, resolved = false): CommentRec => ({
      id, project: PROJECT, path, selector: '#x', anchorMeta: anchorMeta(),
      body: id, author: { id: tom.id, name: tom.name, role: tom.role }, resolved, created: 'now', updated: 'now',
    })
    const here = [rec('a', '/'), rec('b', '/'), rec('c', '/', true)]
    const elsewhere = [rec('d', '/about'), rec('e', '/about', true)]
    // No path: the project-wide list (every page). A path: that page only.
    const listComments = vi.fn((_project: string, path?: string) =>
      Promise.resolve(path === undefined ? [...here, ...elsewhere] : here),
    )
    const { wrapper } = await mountAuthed({ listComments })

    // The total is there before the sidebar was ever opened.
    expect(listComments).toHaveBeenCalledWith(PROJECT)
    await vi.waitFor(() => expect(wrapper.find('.c11n-badge-total').text()).toBe('3'))
    expect(wrapper.find('.c11n-badge-page').text()).toBe('2')
    expect(wrapper.find('.c11n-badge-page').classes()).not.toContain('c11n-badge-zero')
    expect(wrapper.find('.c11n-badge-total').classes()).not.toContain('c11n-badge-zero')
  })

  it('each half is red on its own: 0 here is muted while the project total stays red', async () => {
    const away: CommentRec = {
      id: 'd', project: PROJECT, path: '/about', selector: '#x', anchorMeta: anchorMeta(),
      body: 'd', author: { id: tom.id, name: tom.name, role: tom.role }, resolved: false, created: 'now', updated: 'now',
    }
    const listComments = vi.fn((_project: string, path?: string) =>
      Promise.resolve(path === undefined ? [away] : []),
    )
    const { wrapper } = await mountAuthed({ listComments })
    await vi.waitFor(() => expect(wrapper.find('.c11n-badge-total').text()).toBe('1'))
    expect(wrapper.find('.c11n-badge-page').text()).toBe('0')
    expect(wrapper.find('.c11n-badge-page').classes()).toContain('c11n-badge-zero')
    expect(wrapper.find('.c11n-badge-total').classes()).not.toContain('c11n-badge-zero')
  })

  it('opening the sidebar hides the toolbar and ends comment mode; closing it brings the toolbar back', async () => {
    const { wrapper } = await mountAuthed()
    const comments = useCommentsStore()
    await wrapper.find('.c11n-mode-toggle').trigger('click')
    expect(comments.mode).toBe('pick')

    await wrapper.find('.c11n-sidebar-toggle').trigger('click')
    await nextTick()
    expect(wrapper.find('.c11n-sidebar').exists()).toBe(true)
    expect(wrapper.find('.c11n-toolbar').exists()).toBe(false)
    expect(comments.mode).toBe('off')
    expect(document.querySelector('.c11n-capture-layer')).toBeNull()

    // With the toolbar gone, `c` must not start a comment mode it can't exit.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }))
    await nextTick()
    expect(comments.mode).toBe('off')

    await wrapper.find('.c11n-sidebar-close').trigger('click')
    await nextTick()
    expect(wrapper.find('.c11n-sidebar').exists()).toBe(false)
    expect(wrapper.find('.c11n-toolbar').exists()).toBe(true)
  })

  it('unmount tears the capture layer down', async () => {
    const { wrapper } = await mountAuthed()
    await wrapper.find('.c11n-mode-toggle').trigger('click')
    expect(document.querySelector('.c11n-capture-layer')).not.toBeNull()

    wrapper.unmount()

    expect(document.querySelector('.c11n-capture-layer')).toBeNull()
    expect(document.querySelector('.c11n-mode-banner')).toBeNull()
    expect(document.body.getAttribute('style')).toBeNull()
  })
})
