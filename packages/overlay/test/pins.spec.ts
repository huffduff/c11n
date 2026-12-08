import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { setBackend } from '../src/lib/backend'
import type { C11nBackend, CommentRec } from '../src/lib/api'
import { PROJECT } from '../src/lib/project'
import { useCommentsStore } from '../src/stores/comments'
import { clampPin, paintableViewport, PIN_SIZE, SIDEBAR_WIDTH, TOOLBAR_RESERVE } from '../src/lib/pins'
import PinLayer from '../src/components/PinLayer.vue'

/**
 * jsdom's documentElement reports clientWidth/clientHeight 0 (it has no layout),
 * and PinLayer clamps to that paintable viewport. Pin the numbers the browser
 * would have. They are deliberately NOT jsdom's window defaults (1024×768):
 * if PinLayer ever fell back to innerWidth/innerHeight, the assertions below
 * would still pass on a 1024×768 stub, so the stub must differ.
 */
const VIEWPORT_WIDTH = 900
const VIEWPORT_HEIGHT = 640

/** Own-property override on a jsdom object, cleared by restoreViewport(). */
function setProp(target: object, prop: string, value: unknown): void {
  Object.defineProperty(target, prop, { configurable: true, value })
}

function stubPaintableViewport(width = VIEWPORT_WIDTH, height = VIEWPORT_HEIGHT): void {
  setProp(document.documentElement, 'clientWidth', width)
  setProp(document.documentElement, 'clientHeight', height)
}

function restoreViewport(): void {
  for (const prop of ['clientWidth', 'clientHeight']) {
    delete (document.documentElement as unknown as Record<string, unknown>)[prop]
    delete (document.body as unknown as Record<string, unknown>)[prop]
  }
  delete (document as unknown as Record<string, unknown>).compatMode
  delete (window as unknown as Record<string, unknown>).innerWidth
  delete (window as unknown as Record<string, unknown>).innerHeight
}

function rec(overrides: Partial<CommentRec> = {}): CommentRec {
  return {
    id: 'c1',
    project: PROJECT,
    path: '/pricing',
    selector: '#alpha',
    anchorMeta: {
      tag: 'div',
      text: 'Alpha section',
      rect: { x: 0, y: 0, width: 10, height: 10 },
    },
    body: 'Comment',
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
    subscribePeople: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  }
}

const c1 = () => rec({ id: 'c1', selector: '#alpha', created: '2026-08-19 10:00:00' })
const c2 = () =>
  rec({
    id: 'c2',
    selector: '#beta',
    anchorMeta: { tag: 'p', text: 'Beta text', rect: { x: 0, y: 0, width: 10, height: 10 } },
    created: '2026-08-19 09:00:00',
  })
const orphan = () =>
  rec({
    id: 'c3',
    selector: '#missing',
    anchorMeta: { tag: 'span', text: 'Nowhere to be found', rect: { x: 0, y: 0, width: 1, height: 1 } },
    created: '2026-08-19 11:00:00',
  })

function seedDom() {
  document.body.innerHTML =
    '<div id="alpha">Alpha section</div><p id="beta">Beta text</p>'
}

function seedStore(items: CommentRec[]) {
  const store = useCommentsStore()
  store.currentPath = '/pricing'
  store.items = items
  return store
}

describe('comments store resolvePins', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setBackend(makeMockBackend())
    seedDom()
  })

  it('classifies resolvable comments as pinned (created asc) and dead anchors as orphaned', () => {
    const store = seedStore([c1(), c2(), orphan()])

    const { pinned, orphaned } = store.resolvePins()

    // c2 was created before c1 → stable numbering order is c2, c1
    expect(pinned.map((p) => p.comment.id)).toEqual(['c2', 'c1'])
    expect(pinned[0].el).toBe(document.querySelector('#beta'))
    expect(pinned[1].el).toBe(document.querySelector('#alpha'))
    expect(orphaned.map((c) => c.id)).toEqual(['c3'])
  })

  it('sorts pins by persistent seq when present', () => {
    const s1 = rec({ id: 's1', seq: 5, selector: '#alpha' })
    const s2 = rec({ id: 's2', seq: 2, selector: '#beta' })
    const store = seedStore([s1, s2])

    const { pinned } = store.resolvePins()

    expect(pinned.map((p) => p.comment.id)).toEqual(['s2', 's1'])
  })

  it('exposes orphans on state for the sidebar (Task 12)', () => {
    const store = seedStore([c1(), orphan()])

    store.resolvePins()

    expect(store.orphans.map((c) => c.id)).toEqual(['c3'])
  })

  it('excludes resolved comments entirely', () => {
    const store = seedStore([
      c1(),
      rec({ id: 'c4', resolved: true }),
      rec({ id: 'c5', selector: '#missing', resolved: true }),
    ])

    const { pinned, orphaned } = store.resolvePins()

    expect(pinned.map((p) => p.comment.id)).toEqual(['c1'])
    expect(orphaned).toEqual([])
  })

  it('excludes comments from other paths', () => {
    const store = seedStore([c1(), rec({ id: 'c9', path: '/about' })])

    const { pinned } = store.resolvePins()

    expect(pinned.map((p) => p.comment.id)).toEqual(['c1'])
  })

  it('a comment with neither selector nor anchorMeta is neither pinned nor orphaned', () => {
    const store = seedStore([rec({ id: 'bare', selector: '', anchorMeta: null })])

    const { pinned, orphaned } = store.resolvePins()

    expect(pinned).toEqual([])
    expect(orphaned).toEqual([])
  })

  it('a comment with only a selector (null anchorMeta) can still pin via querySelector', () => {
    const store = seedStore([rec({ id: 'sel-only', anchorMeta: null })])

    const { pinned } = store.resolvePins()

    expect(pinned.map((p) => p.comment.id)).toEqual(['sel-only'])
    expect(pinned[0].el).toBe(document.querySelector('#alpha'))
  })
})

describe('paintableViewport', () => {
  afterEach(restoreViewport)

  it('uses documentElement.clientWidth/Height in standards mode', () => {
    expect(document.compatMode).toBe('CSS1Compat')
    stubPaintableViewport(900, 640)
    setProp(document.body, 'clientWidth', 700) // must be ignored here
    setProp(document.body, 'clientHeight', 2400)

    expect(paintableViewport(document)).toEqual({ width: 900, height: 640 })
  })

  it('uses body.clientWidth/Height in quirks mode, where documentElement.clientHeight is the document height', () => {
    setProp(document, 'compatMode', 'BackCompat')
    // The browser numbers: documentElement is the document, body is the viewport.
    stubPaintableViewport(1200, 2000)
    setProp(document.body, 'clientWidth', 900)
    setProp(document.body, 'clientHeight', 640)

    expect(paintableViewport(document)).toEqual({ width: 900, height: 640 })
  })

  it('falls back to innerWidth/innerHeight when the element reports 0', () => {
    stubPaintableViewport(0, 0)
    setProp(window, 'innerWidth', 777)
    setProp(window, 'innerHeight', 555)

    expect(paintableViewport(document)).toEqual({ width: 777, height: 555 })
  })
})

describe('PinLayer.vue', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null

  beforeEach(() => {
    // Synchronous rAF: tracker recomputes immediately → pins get inline styles.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    stubPaintableViewport()
    setActivePinia((pinia = createPinia()))
    setBackend(makeMockBackend())
    seedDom()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.unstubAllGlobals()
    restoreViewport()
  })

  function mountLayer(items: CommentRec[]) {
    const store = seedStore(items)
    wrapper = mount(PinLayer, { global: { plugins: [pinia] } })
    return { store, wrapper }
  }

  it('renders one numbered pin button per pinned comment, none for orphans', () => {
    const { wrapper } = mountLayer([c1(), c2(), orphan()])

    const pins = wrapper.findAll('.c11n-pin')
    expect(pins).toHaveLength(2)
    expect(pins.map((p) => p.text())).toEqual(['1', '2'])
  })

  it('renders persistent seq number on the pin button when available', () => {
    const s1 = rec({ id: 's1', seq: 42, selector: '#alpha' })
    const { wrapper } = mountLayer([s1])

    const pin = wrapper.find('.c11n-pin')
    expect(pin.text()).toBe('42')
    expect(pin.attributes('aria-label')).toBe('Open comment thread 42')
  })

  it('positions pins from tracker rects (inline fixed left/top)', () => {
    const { wrapper } = mountLayer([c1()])

    const style = wrapper.find('.c11n-pin').attributes('style') ?? ''
    // jsdom rects are all zeros → right+4 / top-4, then clamped to the margin.
    expect(style).toContain('left: 4px')
    expect(style).toContain('top: 4px')
  })

  // Round-3 review: a reviewed page without a doctype is in quirks mode, and
  // there documentElement.clientHeight is the DOCUMENT height. The clamp has to
  // switch to body.clientHeight (the viewport), or an anchor below the fold is
  // "inside the viewport" by document coordinates and its pin is drawn off
  // screen — and the pin for an off-screen anchor is never hidden.
  const fakeRect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

  function quirksViewport(): void {
    setProp(document, 'compatMode', 'BackCompat')
    stubPaintableViewport(1200, 2000) // documentElement: document-sized
    setProp(document.body, 'clientWidth', 900)
    setProp(document.body, 'clientHeight', 640)
  }

  it('hides a below-the-fold pin in quirks mode (body.clientHeight, not document height)', () => {
    quirksViewport()
    // 1000px down: outside the 640px viewport, inside the 2000px document.
    const el = document.querySelector('#alpha') as HTMLElement
    el.getBoundingClientRect = () => fakeRect(100, 1000, 50, 20)

    const { wrapper } = mountLayer([c1()])

    expect(wrapper.find('.c11n-pin').attributes('style') ?? '').toContain('display: none')
  })

  it('clamps to body.clientWidth in quirks mode', () => {
    quirksViewport()
    const el = document.querySelector('#alpha') as HTMLElement
    el.getBoundingClientRect = () => fakeRect(0, 100, 1000, 20)

    const { wrapper } = mountLayer([c1()])

    const style = wrapper.find('.c11n-pin').attributes('style') ?? ''
    expect(style).toContain('left: 874px') // 900 - margin 4 - PIN_SIZE 22
    expect(style).not.toContain('display: none')
  })

  it('clicking a pin opens its thread', async () => {
    const { store, wrapper } = mountLayer([c1(), c2()])
    const openSpy = vi.spyOn(store, 'openThread')

    // pin #1 is c2 (earlier created)
    await wrapper.findAll('.c11n-pin')[0].trigger('click')
    expect(openSpy).toHaveBeenCalledWith('c2')

    await wrapper.findAll('.c11n-pin')[1].trigger('click')
    expect(openSpy).toHaveBeenCalledWith('c1')
  })

  it('drops the pin reactively when its comment is resolved in place', async () => {
    const { store, wrapper } = mountLayer([c1(), c2()])
    expect(wrapper.findAll('.c11n-pin')).toHaveLength(2)

    store.items.find((c) => c.id === 'c1')!.resolved = true
    await nextTick()
    await nextTick()

    expect(wrapper.findAll('.c11n-pin')).toHaveLength(1)
    expect(wrapper.find('.c11n-pin').text()).toBe('1')
  })

  it('re-resolves when the path changes', async () => {
    const { store, wrapper } = mountLayer([c1(), c2()])
    expect(wrapper.findAll('.c11n-pin')).toHaveLength(2)

    store.currentPath = '/about'
    await nextTick()
    await nextTick()

    expect(wrapper.findAll('.c11n-pin')).toHaveLength(0)
  })

  // Review fix (Task 11): late-rendered elements gain pins via mutation-driven
  // re-resolution — the SPA-hydration case.
  it('gains a pin when the anchored element renders after the initial resolve', async () => {
    // c2's element (#beta) is NOT in the DOM yet: starts orphaned.
    document.querySelector('#beta')?.remove()
    const { wrapper } = mountLayer([c1(), c2()])
    expect(wrapper.findAll('.c11n-pin')).toHaveLength(1)

    // Late render (lazy chunk / async component finishes mounting).
    const el = document.createElement('p')
    el.id = 'beta'
    el.textContent = 'Beta text'
    document.body.appendChild(el)
    // Let jsdom deliver the MutationObserver batch, then the (sync-stubbed)
    // rAF recompute runs with cause=mutation → re-resolve.
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()

    const pins = wrapper.findAll('.c11n-pin')
    expect(pins).toHaveLength(2)
    // Count alone is not enough: the pin must also be measured, or it renders
    // display:none until something else happens to schedule a frame.
    expect(pins[0].attributes('style') ?? '').not.toContain('display: none')
  })
})

// Production shape: PinLayer lives inside the overlay's shadow root, so the
// pins it renders are invisible to the light-DOM MutationObserver that drives
// the tracker. Nothing but PinLayer itself can schedule the frame that
// measures a target revealed by a mutation.
describe('PinLayer.vue inside a shadow root', () => {
  let pinia: Pinia
  let wrapper: VueWrapper | null = null
  let frameQueue: FrameRequestCallback[] = []

  function flushFrame() {
    const q = frameQueue
    frameQueue = []
    for (const cb of q) cb(0)
  }

  /** Let jsdom deliver MutationObserver records (microtask checkpoint). */
  const tick = () => new Promise((r) => setTimeout(r, 0))

  const rect = (x: number, y: number, width: number, height: number) =>
    ({ x, y, width, height, top: y, left: x, right: x + width, bottom: y + height, toJSON() {} }) as DOMRect

  beforeEach(() => {
    frameQueue = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frameQueue.push(cb)
      return frameQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    stubPaintableViewport()
    setActivePinia((pinia = createPinia()))
    setBackend(makeMockBackend())
    seedDom()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.unstubAllGlobals()
    restoreViewport()
  })

  it('shows the pin of an element that appears after mount', async () => {
    // The overlay's mount: a host in the light DOM, the app in its shadow root.
    const host = document.createElement('div')
    host.id = 'c11n-root'
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    const mountPoint = document.createElement('div')
    shadow.appendChild(mountPoint)

    // #beta is not rendered yet, so c2 starts orphaned.
    document.querySelector('#beta')?.remove()
    const store = seedStore([c1(), c2()])
    wrapper = mount(PinLayer, { attachTo: mountPoint, global: { plugins: [pinia] } })
    flushFrame()
    await nextTick()
    expect(shadow.querySelectorAll('.c11n-pin')).toHaveLength(1)

    // Late render, e.g. a lazy chunk finishing after the overlay mounted.
    const el = document.createElement('p')
    el.id = 'beta'
    el.textContent = 'Beta text'
    el.getBoundingClientRect = () => rect(100, 50, 20, 10)
    document.body.appendChild(el)

    await tick() // MutationObserver delivers
    flushFrame() // recompute against the OLD target set → c2 gains a pin
    await nextTick() // Vue renders the new pin
    flushFrame() // the refresh-on-change frame that measures it
    await nextTick()

    const pins = [...shadow.querySelectorAll<HTMLElement>('.c11n-pin')]
    expect(pins).toHaveLength(2)
    // pins[0] is c2 (created earlier) and is the one that appeared late.
    expect(pins[0].style.display).not.toBe('none')
    expect(pins[0].getAttribute('style') ?? '').not.toContain('display: none')
    expect(pins[0].style.left).toBe('124px')
    expect(pins[0].style.top).toBe('46px')
    expect(store.orphans).toEqual([])
  })

  it('keeps a pin hidden when its target is gone and nothing brings it back', async () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    document.body.appendChild(host)
    const mountPoint = document.createElement('div')
    host.attachShadow({ mode: 'open' }).appendChild(mountPoint)

    document.querySelector('#beta')?.remove()
    const store = seedStore([c2()])
    wrapper = mount(PinLayer, { attachTo: mountPoint, global: { plugins: [pinia] } })
    flushFrame()
    await nextTick()

    expect(store.orphans.map((c) => c.id)).toEqual(['c2'])
    expect(host.shadowRoot!.querySelectorAll('.c11n-pin')).toHaveLength(0)
  })
})

// 6.2: the placement math, without a layout engine. The browser e2e proves the
// result lands on screen; these pin the numbers down.
describe('clampPin', () => {
  const box = (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  })
  const desktop = { viewportWidth: 1280, viewportHeight: 720 }

  it('sits just right of the element, level with its top', () => {
    expect(clampPin(box(100, 50, 80, 30), desktop)).toEqual({ left: 184, top: 46 })
  })

  it('clamps a full-width element inside the viewport at 1280', () => {
    const placed = clampPin(box(0, 200, 1280, 40), desktop)
    expect(placed).toEqual({ left: 1280 - 4 - PIN_SIZE, top: 196 })
    expect(placed!.left + PIN_SIZE).toBe(1280 - 4)
  })

  it('clamps a full-width element inside the viewport at 375', () => {
    const placed = clampPin(box(0, 200, 375, 40), { viewportWidth: 375, viewportHeight: 720 })
    expect(placed).toEqual({ left: 375 - 4 - PIN_SIZE, top: 196 })
    expect(placed!.left).toBeGreaterThanOrEqual(0)
  })

  it('reserves the open sidebar on the right', () => {
    const placed = clampPin(box(0, 100, 1280, 40), { ...desktop, rightInset: SIDEBAR_WIDTH })
    expect(placed!.left).toBe(1280 - 4 - SIDEBAR_WIDTH - PIN_SIZE)
  })

  it('never pushes a pin left of the margin when the insets exceed the viewport', () => {
    const placed = clampPin(box(0, 100, 200, 40), { viewportWidth: 200, viewportHeight: 400, rightInset: 320 })
    expect(placed!.left).toBe(4)
  })

  it('keeps the top inside the viewport and clear of the toolbar band', () => {
    // Element above the fold: pin would start at -4.
    expect(clampPin(box(10, 0, 50, 20), desktop)!.top).toBe(4)
    // Element at the bottom: pin would sit under the toolbar.
    const bottom = clampPin(box(10, 700, 50, 20), { ...desktop, bottomInset: TOOLBAR_RESERVE })!
    expect(bottom.top).toBe(720 - 4 - TOOLBAR_RESERVE - PIN_SIZE)
  })

  it('keeps the pin below a top-docked toolbar', () => {
    const placed = clampPin(box(10, 0, 50, 20), { ...desktop, topInset: TOOLBAR_RESERVE })!
    expect(placed.top).toBe(4 + TOOLBAR_RESERVE)
  })

  it('returns null when the anchor is entirely outside the viewport', () => {
    expect(clampPin(box(10, -80, 50, 20), desktop)).toBeNull() // scrolled above
    expect(clampPin(box(1300, 100, 50, 20), desktop)).toBeNull() // off to the right
  })

  it('keeps the pin on screen when the element is only partly visible', () => {
    const placed = clampPin(box(-60, 100, 100, 40), desktop)
    expect(placed).toEqual({ left: 44, top: 96 })
  })
})

