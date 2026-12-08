import { defineStore } from 'pinia'
import { effectiveDock, loadDock, saveDock, type Dock } from '../lib/dock'
import { isMobileLayout } from '../lib/layout'

/**
 * Overlay chrome state that several components and the pin clamp share: where
 * the toolbar is docked, and whether the phone layout applies.
 */
export const useUiStore = defineStore('ui', {
  state: () => ({
    /** The chosen dock (desktop meaning); persisted. */
    dock: loadDock() as Dock,
    mobile: typeof window !== 'undefined' ? isMobileLayout(window.innerWidth) : false,
  }),

  getters: {
    /** The dock actually painted (a phone only keeps the edge). */
    effectiveDock(state): Dock {
      return effectiveDock(state.dock, state.mobile)
    },
  },

  actions: {
    setDock(dock: Dock) {
      this.dock = dock
      saveDock(dock)
    },

    /** Called on resize (App.vue); the breakpoint is lib/layout.ts's. */
    setViewportWidth(width: number) {
      this.mobile = isMobileLayout(width)
    },
  },
})
