import { defineStore } from 'pinia'
import { backend } from '../lib/backend'
import { goToSignIn } from '../lib/signin'
import type { Me } from '../lib/types'
import { computed, ref } from 'vue'

/**
 * Auth session state for the overlay.
 *
 * There is no login form any more (ADR 0006): the proxy's gate guarantees a
 * session before this bundle even loads, so `init()` only has to ask who that
 * is. A 401 means the cookie died mid-session — the overlay hands the user to
 * the sign-in page instead of rendering a signed-in shell that cannot read or
 * write anything.
 */
export const useSessionStore = defineStore('session', () => {
  // state: () => ({
    const me = ref<Me | null>(null);
    const loading = ref(false);
    const error = ref<string | null>(null);
    /** The name dialog was opened from the menu (first sign-in opens it itself). */
    const editingName = ref(false);
    const savingName = ref(false);
    const nameError = ref<string | null>(null);
  // }),

  //getters: {
    const isAuthed = computed(() => me.value !== null);
    /**
     * The name dialog shows on first sign-in, until the person has chosen or
     * kept their name, and whenever they asked to edit it.
     */
    const nameDialogOpen = computed(() => isAuthed.value && (editingName.value || !me.value?.nameConfirmed));
  //},

  // actions: {
    async function init() {
      loading.value = true
      error.value = null
      try {
        me.value = await backend.me()
        if (!me.value) goToSignIn('expired')
      } catch {
        // A network failure is not "signed out": bouncing to a page that may
        // also be unreachable would hide the real problem. Leave the overlay
        // signed out and let the next navigation re-check.
        me.value = null
      } finally {
        loading.value = false
      }
    }

    function editName() {
      nameError.value = null
      editingName.value = true
    }

    /** Dismiss an edit. The first-sign-in prompt has no dismiss: it asks once. */
    function cancelNameEdit() {
      editingName.value = false
      nameError.value = null
    }

    /**
     * Save (or just confirm) my display name. Everyone else sees the change on
     * their next read; the online list updates live (c11n/presence).
     */
    async function saveName(name: string) {
      if (!me.value) return
      savingName.value = true
      nameError.value = null
      try {
        const stored = await backend.updateMyName(name)
        me.value = { ...me.value, name: stored, nameConfirmed: true }
        editingName.value = false
      } catch (err) {
        nameError.value = (err as Error).message || 'Could not save your name'
      } finally {
        savingName.value = false
      }
    }

    /**
     * Clear the cookie and leave for the sign-in page. The backend navigates;
     * dropping `me` here keeps the UI from flashing an authed toolbar while
     * the request is in flight.
     */
    async function logout() {
      try {
        await backend.logout()
      } finally {
        me.value = null
      }
    }
  // },
    return {
        init, // App.vue
        me, // peopleStore, App.vue, Toolbar.vue
        isAuthed, // App.vue
        nameDialogOpen, // App.vue
        editName, // Toolbar.vue
        logout, // Toolbar.vue
        cancelNameEdit, // NameDialog.vue
        savingName, // NameDialog.vue
        saveName, // NameDialog.vue
        nameError, // NameDialog.vue

        loading, // tests only
        error, // tests only
    };
})
