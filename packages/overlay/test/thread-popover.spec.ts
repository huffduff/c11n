import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { computePosition } from '@floating-ui/dom'
import { setBackend } from '../src/lib/backend'
import type { C11nBackend, CommentRec, ReplyRec } from '../src/lib/api'
import { PROJECT } from '../src/lib/project'
import { useCommentsStore } from '../src/stores/comments'
import { useSessionStore } from '../src/stores/session'
import ThreadPopover from '../src/components/ThreadPopover.vue'
import { anchorMeta } from './anchor-meta'

vi.mock('@floating-ui/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@floating-ui/dom')>()
  return {
    ...actual,
    computePosition: vi.fn().mockResolvedValue({ x: 12, y: 34 }),
  }
})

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

function reply(overrides: Partial<ReplyRec> = {}): ReplyRec {
  return {
    id: 'r1',
    comment: 'c1',
    body: 'Agreed, way too much',
    author: { id: 'u2', name: 'Ana', role: 'client' },
    created: '2026-08-19 10:05:00',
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
    listReplies: vi.fn().mockResolvedValue([reply()]),
    createReply: vi.fn(),
    subscribe: vi.fn().mockReturnValue(() => {}),
    subscribePeople: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  }
}

async function flush(wrapper: VueWrapper) {
  await wrapper.vm.$nextTick()
  await Promise.resolve()
  await wrapper.vm.$nextTick()
}

describe('ThreadPopover.vue', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    document.body.innerHTML = '<div id="alpha">Alpha section</div>'
    setActivePinia((pinia = createPinia()))
    vi.mocked(computePosition).mockClear()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

  async function mountPopover(comment = rec(), backend: Partial<C11nBackend> = {}) {
    const mock = makeMockBackend(backend)
    setBackend(mock)
    // The actions are role-gated (task 3.10). These tests are about the
    // popover's mechanics, so sign in as the comment's author (role=client),
    // which is allowed to resolve and delete its own thread.
    useSessionStore().me = { id: comment.author.id, email: 'tom@hfdf.io', name: 'Tom', nameConfirmed: true, role: 'client' }
    const store = useCommentsStore()
    store.currentPath = comment.path
    store.items = [comment]
    store.openThread(comment.id)
    wrapper = mount(ThreadPopover, { global: { plugins: [pinia] } })
    await flush(wrapper)
    return { store, mock, wrapper }
  }

  it('renders comment body, author name, and created date', async () => {
    const { wrapper } = await mountPopover()

    expect(wrapper.find('.c11n-popover-body').text()).toBe('Too expensive')
    expect(wrapper.find('.c11n-popover-author').text()).toBe('Tom')
    expect(wrapper.find('.c11n-popover-date').text()).not.toBe('')
  })

  it('renders seq number in header when present', async () => {
    const { wrapper } = await mountPopover(rec({ seq: 7 }))
    const seq = wrapper.find('.c11n-popover-seq')
    expect(seq.exists()).toBe(true)
    expect(seq.text()).toBe('#7')
  })

  it('shows the captured context with the raw UA as its title', async () => {
    const { wrapper } = await mountPopover(
      rec({ anchorMeta: anchorMeta({ viewport: { width: 390, height: 844 }, devicePixelRatio: 3, userAgent: 'curl/8' }) }),
    )
    const line = wrapper.find('.c11n-context')
    expect(line.text()).toBe('390×844 @3x · Unknown browser')
    expect(line.attributes('title')).toBe('curl/8')
  })

  it('loads replies on open and renders them', async () => {
    const { mock, wrapper } = await mountPopover()

    expect(mock.listReplies).toHaveBeenCalledWith('c1')
    const items = wrapper.findAll('.c11n-popover-reply')
    expect(items).toHaveLength(1)
    expect(items[0].text()).toContain('Ana')
    expect(items[0].text()).toContain('Agreed, way too much')
  })

  it('submits a reply through the backend and appends it to the thread', async () => {
    const newReply = reply({ id: 'r2', body: 'Sounds good', author: { id: 'u1', name: 'Tom', role: 'client' } })
    const { mock, wrapper } = await mountPopover(rec(), {
      createReply: vi.fn().mockResolvedValue(newReply),
    })

    await wrapper.find('.c11n-popover-reply-text').setValue('Sounds good')
    await wrapper.find('.c11n-reply-submit').trigger('click')
    await flush(wrapper)

    expect(mock.createReply).toHaveBeenCalledWith('c1', 'Sounds good')
    const items = wrapper.findAll('.c11n-popover-reply')
    expect(items).toHaveLength(2)
    expect(items[1].text()).toContain('Sounds good')
    // textarea cleared after a successful submit
    expect((wrapper.find('.c11n-popover-reply-text').element as HTMLTextAreaElement).value).toBe('')
  })

  it('disables reply submit while empty and while the store is loading', async () => {
    const { store, wrapper } = await mountPopover()

    expect(wrapper.find('.c11n-reply-submit').attributes('disabled')).toBeDefined()

    await wrapper.find('.c11n-popover-reply-text').setValue('text')
    expect(wrapper.find('.c11n-reply-submit').attributes('disabled')).toBeUndefined()

    store.loading = true
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.c11n-reply-submit').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.c11n-popover-reply-text').attributes('disabled')).toBeDefined()
  })

  it('Resolve marks the comment resolved and closes the thread', async () => {
    const { store, mock, wrapper } = await mountPopover()

    await wrapper.find('.c11n-popover-resolve').trigger('click')
    await flush(wrapper)

    expect(mock.setResolved).toHaveBeenCalledWith('c1', true)
    expect(store.items[0].resolved).toBe(true)
    expect(store.activeCommentId).toBeNull()
  })

  it('× closes the thread', async () => {
    const { store, wrapper } = await mountPopover()

    await wrapper.find('.c11n-popover-close').trigger('click')

    expect(store.activeCommentId).toBeNull()
  })

  // ---- Enter-to-save: IME and double-submit (6.6) -------------------------

  function dispatchEnter(
    el: Element,
    init: { isComposing?: boolean; keyCode?: number; shiftKey?: boolean } = {},
  ) {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      shiftKey: init.shiftKey ?? false,
    })
    Object.defineProperty(event, 'isComposing', { value: init.isComposing ?? false })
    Object.defineProperty(event, 'keyCode', { value: init.keyCode ?? 13 })
    el.dispatchEvent(event)
    return event
  }

  async function openCommentEditor(popover: VueWrapper) {
    await popover.find('.c11n-popover-edit').trigger('click')
    return popover.find('.c11n-comment-edit-text')
  }

  it('saves a comment edit on a plain Enter', async () => {
    const { mock, wrapper } = await mountPopover(rec(), {
      editComment: vi.fn().mockResolvedValue(rec({ body: 'edited body' })),
    })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('edited body')

    const event = dispatchEnter(textarea.element)
    await flush(wrapper)

    // Enter is ours: the newline must not reach the textarea.
    expect(event.defaultPrevented).toBe(true)
    expect(mock.editComment).toHaveBeenCalledTimes(1)
    expect(mock.editComment).toHaveBeenCalledWith('c1', 'edited body')
  })

  it('lets Shift+Enter through (a newline, not a save)', async () => {
    const { mock, wrapper } = await mountPopover(rec(), {
      editComment: vi.fn().mockResolvedValue(rec()),
    })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('line one')

    const event = dispatchEnter(textarea.element, { shiftKey: true })
    await flush(wrapper)

    expect(event.defaultPrevented).toBe(false)
    expect(mock.editComment).not.toHaveBeenCalled()
    expect(wrapper.find('.c11n-comment-edit-text').exists()).toBe(true)
  })

  it('does not save on the Enter WebKit sends right after compositionend', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))
      const { mock, wrapper } = await mountPopover(rec(), {
        editComment: vi.fn().mockResolvedValue(rec()),
      })
      const textarea = await openCommentEditor(wrapper)
      await textarea.setValue('imé draft')

      // mount() keeps the wrapper detached; a compositionend only reaches the
      // document-level guard from a connected element.
      document.body.appendChild(textarea.element)
      textarea.element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      const event = dispatchEnter(textarea.element)
      await flush(wrapper)

      expect(event.defaultPrevented).toBe(false)
      expect(mock.editComment).not.toHaveBeenCalled()
      // The editor stays open (the textarea node itself was re-parented above,
      // so assert on the edit block, not on the moved node).
      expect(wrapper.find('.c11n-edit').exists()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not save while an IME is composing (event.isComposing)', async () => {
    const { mock, wrapper } = await mountPopover(rec(), {
      editComment: vi.fn().mockResolvedValue(rec()),
    })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('composition draft')

    // Enter that confirms an IME candidate list: must stay in the textarea.
    const event = dispatchEnter(textarea.element, { isComposing: true })
    await flush(wrapper)

    expect(event.defaultPrevented).toBe(false)
    expect(mock.editComment).not.toHaveBeenCalled()
    expect(wrapper.find('.c11n-comment-edit-text').exists()).toBe(true)
  })

  it('does not save on the legacy IME keyCode 229', async () => {
    const { mock, wrapper } = await mountPopover(rec(), {
      editComment: vi.fn().mockResolvedValue(rec()),
    })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('composition draft')

    dispatchEnter(textarea.element, { keyCode: 229 })
    await flush(wrapper)

    expect(mock.editComment).not.toHaveBeenCalled()
    expect(wrapper.find('.c11n-comment-edit-text').exists()).toBe(true)
  })

  it('saves once when Enter is pressed again while the save is in flight', async () => {
    let resolveEdit!: (r: CommentRec) => void
    const editComment = vi
      .fn()
      .mockImplementation(() => new Promise<CommentRec>((resolve) => (resolveEdit = resolve)))
    const { mock, wrapper } = await mountPopover(rec(), { editComment })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('once only')

    dispatchEnter(textarea.element)
    await flush(wrapper)
    dispatchEnter(textarea.element)
    dispatchEnter(textarea.element)
    await flush(wrapper)

    expect(mock.editComment).toHaveBeenCalledTimes(1)
    resolveEdit(rec({ body: 'once only' }))
    await flush(wrapper)
  })

  it('keeps the editor enabled and the caret in place while saving', async () => {
    let resolveEdit!: (r: CommentRec) => void
    const editComment = vi
      .fn()
      .mockImplementation(() => new Promise<CommentRec>((resolve) => (resolveEdit = resolve)))
    const { wrapper } = await mountPopover(rec(), { editComment })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('caret stays here')

    dispatchEnter(textarea.element)
    await flush(wrapper)

    const el = wrapper.find('.c11n-comment-edit-text')
    // Never `disabled`: that would drop focus mid-save. readonly + aria-busy
    // says "busy" while keeping the selection and the caret.
    expect(el.attributes('disabled')).toBeUndefined()
    expect(el.attributes('readonly')).toBeDefined()
    expect(el.attributes('aria-busy')).toBe('true')
    expect(wrapper.find('.c11n-comment-edit-save').attributes('disabled')).toBeDefined()

    resolveEdit(rec({ body: 'caret stays here' }))
    await flush(wrapper)
  })

  it('saves on Enter while an unrelated store request is loading', async () => {
    const { store, mock, wrapper } = await mountPopover(rec(), {
      editComment: vi.fn().mockResolvedValue(rec({ body: 'edited body' })),
    })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('edited body')
    store.loading = true

    dispatchEnter(textarea.element)
    await flush(wrapper)

    expect(mock.editComment).toHaveBeenCalledWith('c1', 'edited body')
  })

  it('keeps the editor open and the caret back after a failed save, and retries', async () => {
    const editComment = vi
      .fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(rec({ body: 'edited body' }))
    const { store, mock, wrapper } = await mountPopover(rec(), { editComment })
    const textarea = await openCommentEditor(wrapper)
    await textarea.setValue('edited body')
    const focusSpy = vi.spyOn(textarea.element as HTMLTextAreaElement, 'focus')

    dispatchEnter(textarea.element)
    await flush(wrapper)
    expect(store.error).toBe('Could not save edit')
    expect(wrapper.find('.c11n-comment-edit-text').exists()).toBe(true)
    expect(focusSpy).toHaveBeenCalled()

    dispatchEnter(wrapper.find('.c11n-comment-edit-text').element)
    await vi.waitFor(() => expect(store.error).toBeNull())
    expect(mock.editComment).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(wrapper.find('.c11n-comment-edit-text').exists()).toBe(false))
  })

  it('does not submit a reply edit on an IME Enter', async () => {
    const { mock, wrapper } = await mountPopover(rec(), {
      listReplies: vi.fn().mockResolvedValue([reply({ author: { id: 'u1', name: 'Tom', role: 'client' } })]),
      editReply: vi.fn().mockResolvedValue(reply({ body: 'edited reply' })),
    })
    await wrapper.find('.c11n-reply-edit').trigger('click')
    const textarea = wrapper.find('.c11n-reply-edit-text')
    await textarea.setValue('reply draft')

    dispatchEnter(textarea.element, { isComposing: true })
    dispatchEnter(textarea.element, { keyCode: 229 })
    await flush(wrapper)

    expect(mock.editReply).not.toHaveBeenCalled()
    expect(wrapper.find('.c11n-reply-edit-text').exists()).toBe(true)
  })

  it('positions against the anchored element via computePosition (fixed strategy)', async () => {
    await mountPopover()

    expect(computePosition).toHaveBeenCalledTimes(1)
    const [reference, , opts] = vi.mocked(computePosition).mock.calls[0]
    expect(reference).toBe(document.querySelector('#alpha'))
    expect(opts?.strategy).toBe('fixed')
  })

  it('skips positioning when the anchor no longer resolves', async () => {
    await mountPopover(rec({ selector: '#gone', anchorMeta: anchorMeta({ tag: 'div', text: 'Nowhere' }) }))

    expect(computePosition).not.toHaveBeenCalled()
  })

  it('opens on a record that lands after the click (row clicked before the list loaded)', async () => {
    const mock = makeMockBackend()
    setBackend(mock)
    const comment = rec()
    useSessionStore().me = { id: comment.author.id, email: 'tom@hfdf.io', name: 'Tom', nameConfirmed: true, role: 'client' }
    const store = useCommentsStore()
    store.currentPath = comment.path
    // The click happened, the page's comment list has not answered yet.
    store.openThread(comment.id)
    wrapper = mount(ThreadPopover, { global: { plugins: [pinia] } })
    await flush(wrapper)
    expect(wrapper.find('.c11n-popover').exists()).toBe(false)

    store.items = [comment]
    await flush(wrapper)

    expect(wrapper.find('.c11n-popover-body').text()).toBe('Too expensive')
    expect(mock.listReplies).toHaveBeenCalledWith('c1')
    expect(computePosition).toHaveBeenCalledTimes(1)
  })
})
