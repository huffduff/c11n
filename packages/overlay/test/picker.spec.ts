import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { startPicking, getLastPickedElement, setLastPickedElement } from '../src/lib/picker'

let cleanup: (() => void) | null = null

function click(el: Element): MouseEvent {
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })
  el.dispatchEvent(ev)
  return ev
}

function hover(el: Element): void {
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, composed: true }))
}

function unhover(el: Element): void {
  el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, composed: true }))
}

describe('startPicking', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    setLastPickedElement(null)
  })

  afterEach(() => {
    cleanup?.()
    cleanup = null
  })

  it('click on a page element calls onPick with the target and prevents default', () => {
    const target = document.createElement('button')
    target.id = 'buy'
    document.body.appendChild(target)
    const onPick = vi.fn()
    cleanup = startPicking(onPick)

    const ev = click(target)

    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(target)
    expect(ev.defaultPrevented).toBe(true)
  })

  it('records the picked element as lastPickedElement', () => {
    const target = document.createElement('p')
    document.body.appendChild(target)
    cleanup = startPicking(() => {})

    click(target)

    expect(getLastPickedElement()).toBe(target)
  })

  it('ignores clicks originating inside the #c11n-root host', () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    const inner = document.createElement('button')
    host.appendChild(inner)
    document.body.appendChild(host)
    const onPick = vi.fn()
    cleanup = startPicking(onPick)

    const ev = click(inner)

    expect(onPick).not.toHaveBeenCalled()
    expect(ev.defaultPrevented).toBe(false)
  })

  it('cleanup removes listeners — subsequent clicks are no-ops', () => {
    const target = document.createElement('button')
    document.body.appendChild(target)
    const onPick = vi.fn()
    const stop = startPicking(onPick)
    stop()

    const ev = click(target)

    expect(onPick).not.toHaveBeenCalled()
    expect(ev.defaultPrevented).toBe(false)
  })

  it('sets crosshair cursor on body and restores the previous inline value on cleanup', () => {
    document.body.style.cursor = 'pointer'
    const stop = startPicking(() => {})

    expect(document.body.style.cursor).toBe('crosshair')
    stop()
    expect(document.body.style.cursor).toBe('pointer')
  })

  it('hover draws a shadow-root highlight and never touches the target element', () => {
    const target = document.createElement('div')
    target.style.outline = '1px dotted red'
    target.className = 'customer-card'
    target.setAttribute('style', 'outline: 1px dotted red; color: blue')
    document.body.appendChild(target)
    const before = { style: target.getAttribute('style'), cls: target.getAttribute('class') }
    const stop = startPicking(() => {})

    hover(target)
    const box = document.querySelector('.c11n-highlight') as HTMLElement | null
    expect(box).not.toBeNull()
    expect(box!.style.display).toBe('block')
    // ADR 0004: the reviewed element keeps its markup exactly as it was.
    expect(target.getAttribute('style')).toBe(before.style)
    expect(target.getAttribute('class')).toBe(before.cls)

    unhover(target)
    expect((document.querySelector('.c11n-highlight') as HTMLElement).style.display).toBe('none')

    // highlight active at cleanup time is torn down with the picker
    hover(target)
    stop()
    expect(document.querySelector('.c11n-highlight')).toBeNull()
    expect(target.getAttribute('style')).toBe(before.style)
    expect(target.getAttribute('class')).toBe(before.cls)
  })

  it('does not highlight elements inside the #c11n-root host', () => {
    const host = document.createElement('div')
    host.id = 'c11n-root'
    const inner = document.createElement('button')
    host.appendChild(inner)
    document.body.appendChild(host)
    cleanup = startPicking(() => {})

    hover(inner)

    const box = document.querySelector('.c11n-highlight') as HTMLElement | null
    expect(box?.style.display ?? 'none').toBe('none')
  })
})
