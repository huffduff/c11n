<script setup lang="ts">
// Authed toolbar: drag handle, logo, comment-mode toggle, comment list, the
// unresolved badge, who else is online (opens People), and my own avatar (a
// menu with Sign out). Dragging the handle snaps the bar to one of six docks
// (lib/dock.ts); the DOM wiring for comment mode stays in App.vue.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import Avatar from './Avatar.vue'
import { useCommentsStore } from '../stores/comments'
import { usePeopleStore } from '../stores/people'
import { useSessionStore } from '../stores/session'
import { useUiStore } from '../stores/ui'
import { canComment } from '../lib/permissions'
import { nearestDock, stepDock, type Dock } from '../lib/dock'
import { paintableViewport } from '../lib/pins'
import { storeToRefs } from 'pinia'

import { GripVertical, UserPlus, Plus, TagPlus, MessageSquarePlus, MessagesSquare } from '@lucide/vue'

/** Pointer travel before a press on the handle becomes a drag. */
const DRAG_THRESHOLD_PX = 4

const session = useSessionStore();
const { me } = storeToRefs(session);

const comments = useCommentsStore();
const { mode, sidebarOpen, unresolvedCount } = storeToRefs(comments);

const people = usePeopleStore();
const { others, overflow, stack } = storeToRefs(people);

const ui = useUiStore()
const { mobile, effectiveDock } = storeToRefs(ui);

const bar = ref<HTMLElement | null>(null)
const self = ref<HTMLElement | null>(null)
const menuOpen = ref(false)

function toggleMode() {
  if (mode.value === 'pick') comments.exitPickMode()
  else comments.enterPickMode()
}

function openPeople() {
  menuOpen.value = false
  comments.exitPickMode()
  people.openDialog()
}

function editName() {
  menuOpen.value = false
  comments.exitPickMode()
  session.editName()
}

const peopleLabel = computed(() => {
  const n = others.value.length
  return n === 0 ? 'People (only you online)' : `People (${n} other${n === 1 ? '' : 's'} online)`
})

// ---- Self menu ------------------------------------------------------------

function onOutsidePointer(event: PointerEvent) {
  if (self.value && !event.composedPath().includes(self.value)) menuOpen.value = false
}

watch(menuOpen, (open) => {
  if (open) window.addEventListener('pointerdown', onOutsidePointer, true)
  else window.removeEventListener('pointerdown', onOutsidePointer, true)
})

// Entering comment mode puts a layer over the page; the menu should not float
// above it.
watch(mode,
  () => {
    menuOpen.value = false
  },
)

// ---- Drag to dock -----------------------------------------------------------

interface Drag {
  pointerId: number
  startX: number
  startY: number
  /** Pointer offset inside the bar, so the bar does not jump under the cursor. */
  offsetX: number
  offsetY: number
  width: number
  height: number
  moved: boolean
}

let drag: Drag | null = null
const dragPosition = ref<{ left: number; top: number; width: number } | null>(null)
const dragTarget = ref<Dock | null>(null)

function barCenter(left: number, top: number, width: number, height: number) {
  return { x: left + width / 2, y: top + height / 2 }
}

function onGripDown(event: PointerEvent) {
  if (event.button !== 0 || !bar.value) return
  const rect = bar.value.getBoundingClientRect()
  drag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
    width: rect.width,
    height: rect.height,
    moved: false,
  };
  (event.currentTarget as Element).setPointerCapture?.(event.pointerId)
  event.preventDefault()
}

function onGripMove(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return
  if (!drag.moved) {
    const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
    if (distance < DRAG_THRESHOLD_PX) return
    drag.moved = true
    menuOpen.value = false
  }
  const vp = paintableViewport(document)
  const left = clamp(event.clientX - drag.offsetX, 0, Math.max(0, vp.width - drag.width))
  const top = clamp(event.clientY - drag.offsetY, 0, Math.max(0, vp.height - drag.height))
  dragPosition.value = { left, top, width: drag.width }
  dragTarget.value = nearestDock(barCenter(left, top, drag.width, drag.height), vp, mobile.value)
}

function onGripUp(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return
  if (drag.moved && dragTarget.value) ui.setDock(dragTarget.value)
  endDrag()
}

function endDrag() {
  drag = null
  dragPosition.value = null
  dragTarget.value = null
}

function onGripKey(event: KeyboardEvent) {
  const next = stepDock(effectiveDock.value, event.key, mobile.value)
  if (!next) return
  event.preventDefault()
  ui.setDock(next)
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onOutsidePointer, true)
})

const barStyle = computed(() => {
  const p = dragPosition.value
  if (!p) return undefined
  return {
    left: `${p.left}px`,
    top: `${p.top}px`,
    right: 'auto',
    bottom: 'auto',
    width: `${p.width}px`,
    transform: 'none',
  }
})
</script>

<template>
  <div
    v-if="dragTarget"
    :class="[
      'c11n-docked',
      'c11n-dock-ghost',
      `c11n-dock-${dragTarget}`,
    ]"
    :style="{ width: `${dragPosition?.width ?? 0}px` }"
    aria-hidden="true"
  ></div>
  <div
    ref="bar"
    :class="[
      'c11n-toolbar',
      'c11n-docked',
      `c11n-dock-${effectiveDock}`,
      { 'c11n-dragging': dragPosition, 'c11n-beside-sidebar': sidebarOpen },
    ]"
    :style="barStyle"
    :data-dock="effectiveDock"
  >
    <button
      class="c11n-grip"
      type="button"
      aria-label="Move toolbar"
      title="Drag to move · arrow keys to dock"
      @pointerdown="onGripDown"
      @pointermove="onGripMove"
      @pointerup="onGripUp"
      @pointercancel="endDrag"
      @lostpointercapture="endDrag"
      @keydown="onGripKey"
    >
      <GripVertical aria-hidden="true" :size="16"></GripVertical>
    </button>
    <span class="c11n-logo">c11n</span>
    <button
      v-if="canComment(me?.role)"
      :class="[
        'c11n-mode-toggle',
        { 'c11n-mode-on': mode === 'pick' }
      ]"
      type="button"
      :title="mode === 'pick' ? 'Exit comment mode' : 'Comment on an element'"
      :aria-pressed="mode === 'pick'"
      @click="toggleMode"
    >
        <!-- <TagPlus :size="16"></TagPlus> -->
        <MessageSquarePlus :size="16"></MessageSquarePlus>
    </button>
    <button
      :class="[
        'c11n-sidebar-toggle',
        { 'c11n-mode-on': sidebarOpen }
      ]"
      type="button"
      :title="sidebarOpen ? 'Hide comment list' : 'Show comment list'"
      :aria-pressed="sidebarOpen"
      @click="comments.toggleSidebar()"
    >
      <MessagesSquare :size="16"></MessagesSquare>
    </button>
    <span v-if="unresolvedCount > 0" class="c11n-badge">
      {{ unresolvedCount }}
    </span>

    <button
      class="c11n-people-toggle"
      type="button"
      :aria-label="peopleLabel"
      :title="peopleLabel"
      @click="openPeople"
    >
      <span v-if="stack.length" class="c11n-stack">
        <Avatar
          v-for="u in stack"
          :key="u.id"
          class="c11n-stack-avatar"
          :id="u.id"
          :name="u.name"
          :role="u.role"
        />
        <span v-if="overflow" class="c11n-stack-more">+{{ overflow }}</span>
      </span>
      <UserPlus v-else :size="16" aria-hidden="true"></UserPlus>
    </button>

    <div v-if="me" ref="self" class="c11n-self">
      <button
        class="c11n-self-toggle"
        type="button"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        :aria-label="`Account: ${me.name}`"
        @click="menuOpen = !menuOpen"
      >
        <Avatar :id="me.id" :name="me.name" :email="me.email" />
      </button>
      <div
        v-if="menuOpen"
        class="c11n-self-menu"
        role="menu"
        :aria-label="me.name"
        @keydown.escape.stop="menuOpen = false"
      >
        <div class="c11n-self-name">{{ me.name }}</div>
        <div class="c11n-self-email">{{ me.email }}</div>
        <div class="c11n-self-role">{{ me.role }}</div>
        <button class="c11n-self-edit-name" type="button" role="menuitem" @click="editName">
          Edit name
        </button>
        <button class="c11n-signout" type="button" role="menuitem" @click="session.logout()">
          Sign out
        </button>
      </div>
    </div>
  </div>
</template>
