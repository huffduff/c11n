<script setup lang="ts">
// Floating comment composer, shown while the store holds a pendingAnchor.
// Positioned against the picked element (module-level slot in picker.ts —
// element refs stay out of Pinia state) via @floating-ui/dom. On a phone it is
// a bottom sheet (6.7): the desktop anchor position is skipped, CSS pins it to
// the viewport bottom, and the visualViewport keyboard inset keeps it above
// the on-screen keyboard.
import { onMounted, ref, watch } from 'vue'
import { computePosition, flip, offset, shift } from '@floating-ui/dom'
import { useCommentsStore } from '../stores/comments'
import { getLastPickedElement } from '../lib/picker'
import { clampPanelPosition } from '../lib/layout'
import { paintableViewport } from '../lib/pins'
import { useIsMobileLayout, useKeyboardInset } from '../lib/viewport'
import { storeToRefs } from 'pinia'

const comments = useCommentsStore()
const { loading, error } = storeToRefs(comments);

const body = ref('')
const panel = ref<HTMLElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)
const mobile = useIsMobileLayout()
const keyboardInset = useKeyboardInset()

async function place(): Promise<void> {
  if (mobile.value || !panel.value) return
  const reference = getLastPickedElement()
  // A disconnected reference measures 0×0 at (0,0) — the composer would pin
  // to the viewport corner. Fall back to the default centered position.
  if (!reference || !reference.isConnected) return
  const { x, y } = await computePosition(reference, panel.value, {
    placement: 'bottom-start',
    strategy: 'fixed',
    middleware: [offset(8), flip(), shift({ padding: 8 })],
  })
  if (!panel.value) return
  // floating-ui shifts against the layout viewport; this is the structural
  // guarantee that a panel wider/taller than it still starts inside (6.7).
  const box = panel.value.getBoundingClientRect()
  const vp = paintableViewport(document)
  const position = clampPanelPosition(x, y, { width: box.width, height: box.height }, vp)
  panel.value.style.left = `${position.x}px`
  panel.value.style.top = `${position.y}px`
}

onMounted(async () => {
  textarea.value?.focus()
  await place()
})

// Desktop → phone (or back) while the composer is open: the mobile sheet owns
// positioning through CSS, so drop the inline left/top it would override.
watch(mobile, async (isMobile) => {
  if (!panel.value) return
  if (isMobile) {
    panel.value.style.left = ''
    panel.value.style.top = ''
  } else {
    await place()
  }
})

function save() {
  comments.saveComment(body.value)
}
</script>

<template>
  <div
    ref="panel"
    class="c11n-composer"
    :class="{ 'c11n-mobile-panel': mobile }"
    :style="{ '--c11n-kb-inset': `${keyboardInset}px` }"
  >
    <textarea
      ref="textarea"
      v-model="body"
      class="c11n-composer-text"
      placeholder="Leave a comment…"
      rows="3"
      :disabled="loading"
    />
    <p v-if="error" class="c11n-composer-error">{{ error }}</p>
    <div class="c11n-composer-actions">
      <button
        class="c11n-btn c11n-btn-ghost c11n-composer-cancel"
        type="button"
        :disabled="loading"
        @click="comments.cancelCompose()"
      >
        Cancel
      </button>
      <button
        class="c11n-btn c11n-composer-save"
        type="button"
        :disabled="loading || !body.trim()"
        @click="save"
      >
        {{ loading ? 'Saving…' : 'Save' }}
      </button>
    </div>
  </div>
</template>
