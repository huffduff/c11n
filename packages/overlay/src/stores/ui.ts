import { defineStore } from 'pinia'
import { effectiveDock as getEffectiveDock, loadDock, saveDock, type Dock } from '../lib/dock'
import { isMobileLayout } from '../lib/layout'
import { computed, ref } from 'vue';

/**
 * Overlay chrome state that several components and the pin clamp share: where
 * the toolbar is docked, and whether the phone layout applies.
 */
export const useUiStore = defineStore('ui', () => {
  // state: () => ({
    /** The chosen dock (desktop meaning); persisted. */
    const dock = ref<Dock>(loadDock());
    const mobile = ref(typeof window !== 'undefined' ? isMobileLayout(window.innerWidth) : false);
  // }),

  // getters: {
    /** The dock actually painted (a phone only keeps the edge). */
    const effectiveDock = computed((): Dock => {
        return getEffectiveDock(dock.value, mobile.value)
    });
  // },

  // actions: {
    function setDock(d: Dock) {
      dock.value = d
      saveDock(d)
    }

    /** Called on resize (App.vue); the breakpoint is lib/layout.ts's. */
    function setViewportWidth(width: number) {
      mobile.value = isMobileLayout(width)
    }
  // },
  //
    return { dock, mobile, effectiveDock, setDock, setViewportWidth };
})
