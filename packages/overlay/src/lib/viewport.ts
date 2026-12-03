/**
 * Reactive small-screen state for the overlay components (6.7).
 *
 * The CSS media query paints the phone layout; the components need the same
 * answer in JS (skip anchor positioning, add the keyboard offset, reserve the
 * sheet in the pin clamp), so this is the one listener both sides sit on.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { isMobileLayout, keyboardInset } from './layout'

/** True when the layout viewport is narrower than the phone breakpoint. */
export function useIsMobileLayout() {
  const mobile = ref(typeof window !== 'undefined' ? isMobileLayout(window.innerWidth) : false)
  const update = () => {
    mobile.value = isMobileLayout(window.innerWidth)
  }
  onMounted(() => {
    update()
    window.addEventListener('resize', update)
  })
  onBeforeUnmount(() => window.removeEventListener('resize', update))
  return mobile
}

/**
 * Pixels covered at the bottom of the layout viewport by the on-screen
 * keyboard. visualViewport is absent in old browsers and in jsdom: the value
 * stays 0 and a composer keeps its normal bottom offset.
 */
export function useKeyboardInset() {
  const inset = ref(0)
  const update = () => {
    inset.value = keyboardInset(window.innerHeight, window.visualViewport ?? null)
  }
  onMounted(() => {
    update()
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
  })
  onBeforeUnmount(() => {
    window.visualViewport?.removeEventListener('resize', update)
    window.visualViewport?.removeEventListener('scroll', update)
    window.removeEventListener('resize', update)
  })
  return inset
}
