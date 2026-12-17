<script setup lang="ts">
// Project-wide comment list: slide-in right panel, unresolved/resolved tabs,
// grouped by page path with the current page first. Rows on the current page
// open the thread + flash the anchored element; rows on another page navigate
// to its stored key (the proxy serves the SPA on every path, so location.assign
// is an acceptable v1 cross-page jump — no SPA-router integration yet). For a
// path-keyed page that is a full document load; for a hash-routed app's key
// (`/#/article/x`, ADR 0010) the pathname does not change, so it is a
// same-document navigation the app's own router handles and the overlay
// re-anchors off the hashchange.
import { computed, onBeforeUnmount, ref } from 'vue'
import { X } from '@lucide/vue'
import { useCommentsStore } from '../stores/comments'
import { useSessionStore } from '../stores/session'
import { canResolve } from '../lib/permissions'
import { resolveAnchor } from '../lib/anchor'
import { createHighlightBox } from '../lib/highlight'
import type { CommentRec } from '../lib/types'
import { storeToRefs } from 'pinia'

const FLASH_MS = 1200
const FLASH_COLOR = '#f5a94f'

const comments = useCommentsStore();
const {
    loading,
    sidebarLoading,
    sidebarComments,
    currentPath,
    orphans,
} = storeToRefs(comments);


const tab = ref<'unresolved' | 'resolved'>('unresolved')

const filtered = computed(() =>
  sidebarComments.value.filter((c) => (tab.value === 'resolved' ? c.resolved : !c.resolved)),
)

interface PathGroup {
  path: string
  label: string
  comments: CommentRec[]
}

/** Group by path; the current page leads as 'This page', the rest sort by path. */
const groups = computed<PathGroup[]>(() => {
  const byPath = new Map<string, CommentRec[]>()
  for (const c of filtered.value) {
    const list = byPath.get(c.path)
    if (list) list.push(c)
    else byPath.set(c.path, [c])
  }
  const out: PathGroup[] = []
  const current = byPath.get(currentPath.value)
  if (current) out.push({ path: currentPath.value, label: 'This page', comments: current })
  for (const path of [...byPath.keys()].sort()) {
    if (path === currentPath.value) continue
    out.push({ path, label: path, comments: byPath.get(path)! })
  }
  return out
})

const orphanIds = computed(() => new Set(orphans.value.map((c) => c.id)))

/**
 * Orphans are computed for the CURRENT page only (resolvePins reads this
 * page's DOM), so rows from other paths never get the badge — we can't know
 * whether their anchors resolve without visiting them.
 */
function isOrphan(c: CommentRec): boolean {
  return c.path === currentPath.value && orphanIds.value.has(c.id)
}

function truncate(body: string): string {
  return body.length > 80 ? `${body.slice(0, 79)}…` : body
}


function displayDate(created: string): string {
  const d = new Date(created.replace(' ', 'T'))
  return Number.isNaN(d.getTime()) ? created : d.toLocaleDateString()
}

function onRowClick(c: CommentRec) {
  if (c.path === currentPath.value) {
    comments.openThread(c.id)
    flash(c)
  } else {
    // Navigate to the stored key. Normal paths: a full page load (the
    // overlay re-injects and re-anchors on the new path). Hash routes: the
    // pathname is unchanged, so this is a same-document navigation — the
    // app's router sees the fragment, and the overlay re-anchors off the
    // hashchange (ADR 0010).
    location.assign(c.path)
  }
}

/**
 * Scroll the anchored element into view and flash it. The element lives in the
 * reviewed page's light DOM and is never written to (ADR 0004): the visible
 * flash is a ring inside our shadow root that tracks the element's rect, so a
 * re-flash only retargets it and nothing is left behind on the customer's
 * markup.
 */
const highlight = createHighlightBox()
let flashTimer: ReturnType<typeof setTimeout> | null = null

function flash(c: CommentRec) {
  const el = resolveAnchor({ selector: c.selector, meta: c.anchorMeta })
  if (!(el instanceof HTMLElement)) return
  el.scrollIntoView?.({ behavior: 'smooth', block: 'center' })

  if (flashTimer !== null) clearTimeout(flashTimer)
  highlight.show(el, { color: FLASH_COLOR, width: 3, pad: 2 })
  flashTimer = setTimeout(() => {
    highlight.hide()
    flashTimer = null
  }, FLASH_MS)
}

onBeforeUnmount(() => {
  if (flashTimer !== null) clearTimeout(flashTimer)
  flashTimer = null
  highlight.destroy()
})

// ---- Reopen (task 3.10) ---------------------------------------------------
// Owner/team reopen any thread, a client only its own, never the agent. The
// action lives on the Resolved tab, where a closed thread can be found; the
// popover has the same control once the row is open.
const session = useSessionStore()
const { me } = storeToRefs(session);

function canReopen(c: CommentRec): boolean {
  return c.resolved && canResolve(me.value?.role, c.author.id === me.value?.id)
}

async function reopen(c: CommentRec) {
  await comments.reopen(c.id)
}
</script>

<template>
  <aside class="c11n-sidebar" aria-label="Comments">
    <div class="c11n-sidebar-header">
      <span class="c11n-sidebar-title">Comments</span>
      <button
        class="c11n-sidebar-close"
        type="button"
        aria-label="Close comments panel"
        @click="comments.toggleSidebar()"
      >
        <X></X>
      </button>
    </div>

    <div class="c11n-sidebar-tabs" role="tablist">
      <button
        :class="['c11n-sidebar-tab', { 'c11n-tab-on': tab === 'unresolved' }]"
        type="button"
        role="tab"
        :aria-selected="tab === 'unresolved'"
        @click="tab = 'unresolved'"
      >
        Unresolved
      </button>
      <button
        :class="['c11n-sidebar-tab', { 'c11n-tab-on': tab === 'resolved' }]"
        type="button"
        role="tab"
        :aria-selected="tab === 'resolved'"
        @click="tab = 'resolved'"
      >
        Resolved
      </button>
    </div>

    <p v-if="sidebarLoading" class="c11n-sidebar-loading">Loading…</p>
    <div v-else class="c11n-sidebar-list">
      <p v-if="groups.length === 0" class="c11n-sidebar-empty">
        No {{ tab }} comments yet
      </p>
      <section v-for="g in groups" :key="g.path" class="c11n-sidebar-group">
        <h3 class="c11n-sidebar-group-label">{{ g.label }}</h3>
        <div v-for="c in g.comments" :key="c.id" class="c11n-sidebar-row-wrap">
          <button
            :class="['c11n-sidebar-row', { 'c11n-orphan': isOrphan(c) }]"
            type="button"
            @click="onRowClick(c)"
          >
            <span class="c11n-sidebar-row-body">
              <span v-if="c.seq" class="c11n-sidebar-row-seq">#{{ c.seq }}</span>
              {{ truncate(c.body) }}
            </span>
            <span class="c11n-sidebar-row-meta">
              <span class="c11n-sidebar-row-author">{{ c.author.name }}</span>
              <span class="c11n-sidebar-row-date">{{ displayDate(c.created) }}</span>
              <span v-if="isOrphan(c)" class="c11n-orphan-flag">⚠ element not found</span>
            </span>
          </button>
          <button
            v-if="canReopen(c)"
            class="c11n-sidebar-reopen"
            type="button"
            :aria-label="`Reopen ${truncate(c.body)}`"
            :disabled="loading"
            @click="reopen(c)"
          >
            Reopen
          </button>
        </div>
      </section>
    </div>
  </aside>
</template>
