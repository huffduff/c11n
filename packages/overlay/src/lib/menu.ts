/**
 * Shared behaviour for the overlay's action menus: a native `popover="auto"`
 * opened by a `popovertarget` button. The browser supplies the top layer
 * (above modal dialogs, unclipped by scrolling ancestors), light dismiss, Esc,
 * aria-expanded on the trigger and focus return; this adds the floating-ui
 * placement, first-item focus and arrow-key movement.
 *
 * Markup contract: the trigger carries `popovertarget` and `aria-controls`
 * set to the menu's id; the menu has class `c11n-menu`, `role="menu"`, and
 * binds `@toggle` / `@keydown` to the returned handlers. A one-click item
 * closes the menu itself with `popovertarget` + `popovertargetaction="hide"`.
 */
import { onBeforeUnmount } from 'vue'
import { autoUpdate, computePosition, flip, offset, shift, type Placement } from '@floating-ui/dom'

const ITEM = '[role="menuitem"]:not(:disabled)'

export interface MenuPopoverOptions {
  /** Read on every reposition, so it may follow live state (the toolbar dock). */
  placement?: () => Placement
  /** Gap between the trigger and the menu, in px. */
  offset?: number
}

export function useMenuPopover(options: MenuPopoverOptions = {}) {
  const placement = options.placement ?? (() => 'bottom-end' as const)
  const gap = options.offset ?? 4

  // Auto popovers close each other, so a component has at most one menu open.
  // A menu removed from the DOM while open hides without a `toggle` event, so
  // the next toggle and unmount also stop whatever is left running.
  let stopPositioning: (() => void) | null = null

  function release() {
    stopPositioning?.()
    stopPositioning = null
  }

  // `toggle` fires after the popover has already painted, and computePosition
  // resolves later still, so the menu stays hidden (CSS, until `data-placed`)
  // until its first position lands; otherwise it flashes at the top left.
  // Focus waits too: a visibility:hidden element cannot take it.
  function onToggle(event: Event) {
    release()
    const menu = event.target as HTMLElement
    delete menu.dataset.placed
    if ((event as ToggleEvent).newState !== 'open') return

    const root = menu.getRootNode() as Document | ShadowRoot
    const trigger = root.querySelector<HTMLElement>(`[aria-controls="${menu.id}"]`)
    if (!trigger) return
    stopPositioning = autoUpdate(trigger, menu, async () => {
      const { x, y } = await computePosition(trigger, menu, {
        placement: placement(),
        strategy: 'fixed',
        middleware: [offset(gap), flip(), shift({ padding: 8 })],
      })
      if (!menu.matches(':popover-open')) return
      menu.style.left = `${x}px`
      menu.style.top = `${y}px`
      if (menu.dataset.placed === undefined) {
        menu.dataset.placed = ''
        menu.querySelector<HTMLElement>(ITEM)?.focus()
      }
    })
  }

  function onKeydown(event: KeyboardEvent) {
    const menu = event.currentTarget as HTMLElement
    const items = [...menu.querySelectorAll<HTMLElement>(ITEM)]
    if (!items.length) return
    const i = items.indexOf(event.target as HTMLElement)
    let next: HTMLElement | undefined
    switch (event.key) {
      case 'ArrowDown':
        next = items[(i + 1) % items.length]
        break
      case 'ArrowUp':
        next = items[(i - 1 + items.length) % items.length]
        break
      case 'Home':
        next = items[0]
        break
      case 'End':
        next = items[items.length - 1]
        break
      default:
        return
    }
    event.preventDefault()
    next?.focus()
  }

  onBeforeUnmount(release)

  return { onToggle, onKeydown }
}

/** Close a menu from script (state changes the user did not click through). */
export function hideMenu(menu: HTMLElement | null | undefined) {
  try {
    if (menu?.matches(':popover-open')) menu.hidePopover()
  } catch {
    // No popover support (old engine, test DOM): nothing is showing to hide.
  }
}
