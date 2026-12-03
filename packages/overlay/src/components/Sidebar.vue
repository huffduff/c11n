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
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useCommentsStore } from '../stores/comments'
import { useSessionStore } from '../stores/session'
import { backend } from '../lib/backend'
import { canResolve } from '../lib/permissions'
import { resolveAnchor } from '../lib/anchor'
import { createHighlightBox } from '../lib/highlight'
import type { AnchorMeta } from '../lib/anchor'
import type { CommentRec, Member, Role } from '../lib/types'

const EMPTY_META: AnchorMeta = { tag: '', text: '', rect: { x: 0, y: 0, width: 0, height: 0 } }
const FLASH_MS = 1200
const FLASH_COLOR = '#f5a94f'

const store = useCommentsStore()
const tab = ref<'unresolved' | 'resolved'>('unresolved')

const filtered = computed(() =>
  store.sidebarComments.filter((c) => (tab.value === 'resolved' ? c.resolved : !c.resolved)),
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
  const current = byPath.get(store.currentPath)
  if (current) out.push({ path: store.currentPath, label: 'This page', comments: current })
  for (const path of [...byPath.keys()].sort()) {
    if (path === store.currentPath) continue
    out.push({ path, label: path, comments: byPath.get(path)! })
  }
  return out
})

const orphanIds = computed(() => new Set(store.orphans.map((c) => c.id)))

/**
 * Orphans are computed for the CURRENT page only (resolvePins reads this
 * page's DOM), so rows from other paths never get the badge — we can't know
 * whether their anchors resolve without visiting them.
 */
function isOrphan(c: CommentRec): boolean {
  return c.path === store.currentPath && orphanIds.value.has(c.id)
}

function truncate(body: string): string {
  return body.length > 80 ? `${body.slice(0, 79)}…` : body
}

function displayName(name?: string): string {
  return name || 'author'
}

function displayDate(created: string): string {
  const d = new Date(created.replace(' ', 'T'))
  return Number.isNaN(d.getTime()) ? created : d.toLocaleDateString()
}

function onRowClick(c: CommentRec) {
  if (c.path === store.currentPath) {
    store.openThread(c.id)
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
  const el = resolveAnchor({ selector: c.selector, meta: c.anchorMeta ?? EMPTY_META })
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

// ---- Invite (task 3.9, ADR 0006 copy-link MVP) ----------------------------
// owner/team only. The server enforces the same matrix; the UI just avoids
// offering a request the hook will 403. The link is the delivery mechanism in
// the MVP (no SMTP), so it is shown with a Copy button rather than emailed.
const session = useSessionStore()
const inviteEmail = ref('')
const inviteRole = ref<Role>('client')
const inviteLink = ref('')
const inviteError = ref<string | null>(null)
const inviteBusy = ref(false)
const inviteCopied = ref(false)
const linkInput = ref<HTMLInputElement | null>(null)

const canInvite = computed(() => session.me?.role === 'owner' || session.me?.role === 'team')

// ---- Reopen (task 3.10) ---------------------------------------------------
// Owner/team reopen any thread, a client only its own, never the agent. The
// action lives on the Resolved tab, where a closed thread can be found; the
// popover has the same control once the row is open.
function canReopen(c: CommentRec): boolean {
  return c.resolved && canResolve(session.me?.role, c.author === session.me?.id)
}

async function reopen(c: CommentRec) {
  await store.reopen(c.id)
}

/**
 * ADR 0008: team may invite clients only; owner may invite team/client/owner.
 * `agent` is nobody's to invite by hand (it is minted by the agent-token route
 * in Phase 7).
 */
const invitableRoles = computed<Role[]>(() =>
  session.me?.role === 'owner' ? ['team', 'client', 'owner'] : ['client'],
)

// A role that is no longer offered must not stay selected (a session changing
// under the panel is unlikely, but the select is not the place to find out).
watch(invitableRoles, (roles) => {
  if (!roles.includes(inviteRole.value)) inviteRole.value = roles[0]
})

async function submitInvite() {
  inviteBusy.value = true
  inviteError.value = null
  inviteLink.value = ''
  inviteCopied.value = false
  try {
    const res = await backend.invite(inviteEmail.value.trim(), inviteRole.value)
    inviteLink.value = res.link
  } catch (err) {
    const status = (err as { status?: number } | null)?.status
    inviteError.value =
      status === 403
        ? 'Your role cannot invite that user.'
        : (err as Error).message || 'Invite failed, please try again'
  } finally {
    inviteBusy.value = false
  }
}

/**
 * Copy with a fallback: the clipboard API needs a secure context and a user
 * gesture, and it is unavailable in some embedded browsers. Selecting the
 * text is the fallback the user can still copy by hand (from a readonly input
 * that also makes the link visible).
 */
async function copyInvite() {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(inviteLink.value)
      inviteCopied.value = true
      return
    }
  } catch {
    // Clipboard blocked or unavailable: fall through to selecting the text.
  }
  linkInput.value?.focus()
  linkInput.value?.select()
  inviteCopied.value = true
}

// ---- Members and revoke (6.9, ADR 0006 amended) ---------------------------
// Who may revoke whom is ADR 0008's invite rows read as management rows: owner
// manages team/client/agent, team manages clients, nobody manages an owner and
// nobody manages themselves (a self-revoke would end the owner's own way back
// in). The server enforces the same table; hiding the button is courtesy, not
// access control. `disabled` rows stay visible so a re-invite is discoverable.
const canManageMembers = computed(
  () => session.me?.role === 'owner' || session.me?.role === 'team',
)
const members = ref<Member[]>([])
const membersLoading = ref(false)
const membersError = ref<string | null>(null)
const confirmingMemberId = ref<string | null>(null)
const revokingMemberId = ref<string | null>(null)

function canRevokeMember(m: Member): boolean {
  const me = session.me
  if (!me || m.disabled || m.id === me.id) return false
  if (me.role === 'owner') return m.role !== 'owner'
  if (me.role === 'team') return m.role === 'client'
  return false
}

async function loadMembers(): Promise<void> {
  if (!canManageMembers.value) return
  membersLoading.value = true
  membersError.value = null
  try {
    members.value = await backend.listMembers()
  } catch (err) {
    membersError.value = (err as Error).message || 'Could not load members'
  } finally {
    membersLoading.value = false
  }
}

// The sidebar mounts with the overlay; the role is known by then (App renders
// nothing until `me` answered), and a late role change still loads the list.
onMounted(() => {
  void loadMembers()
})
watch(canManageMembers, (allowed) => {
  if (allowed) void loadMembers()
  else members.value = []
})

async function revokeMember(m: Member): Promise<void> {
  if (revokingMemberId.value) return
  // Two-step like delete: the first click arms, the second confirms.
  if (confirmingMemberId.value !== m.id) {
    confirmingMemberId.value = m.id
    return
  }
  revokingMemberId.value = m.id
  membersError.value = null
  try {
    await backend.revokeMember(m.id)
    confirmingMemberId.value = null
    await loadMembers()
  } catch (err) {
    const status = (err as { status?: number } | null)?.status
    membersError.value =
      status === 403
        ? 'Your role cannot revoke that member.'
        : (err as Error).message || 'Could not revoke the member'
  } finally {
    revokingMemberId.value = null
  }
}

function cancelRevoke(): void {
  confirmingMemberId.value = null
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
        @click="store.toggleSidebar()"
      >
        ×
      </button>
    </div>

    <section v-if="canInvite" class="c11n-invite" aria-label="Invite a reviewer">
      <h3 class="c11n-invite-title">Invite</h3>
      <form class="c11n-invite-form" @submit.prevent="submitInvite">
        <input
          v-model="inviteEmail"
          class="c11n-input c11n-invite-email"
          type="email"
          placeholder="Email"
          aria-label="Invitee email"
          autocomplete="off"
          required
          :disabled="inviteBusy"
        />
        <select
          v-model="inviteRole"
          class="c11n-input c11n-invite-role"
          aria-label="Role"
          :disabled="inviteBusy"
        >
          <option v-for="r in invitableRoles" :key="r" :value="r">{{ r }}</option>
        </select>
        <button
          class="c11n-btn c11n-invite-submit"
          type="submit"
          :disabled="inviteBusy || !inviteEmail"
        >
          {{ inviteBusy ? 'Creating…' : 'Create link' }}
        </button>
      </form>
      <p v-if="inviteError" class="c11n-invite-error" role="alert">{{ inviteError }}</p>
      <div v-if="inviteLink" class="c11n-invite-result">
        <input
          ref="linkInput"
          class="c11n-input c11n-invite-link"
          :value="inviteLink"
          readonly
          aria-label="Invite link"
          @focus="($event.target as HTMLInputElement).select()"
        />
        <button class="c11n-btn c11n-invite-copy" type="button" @click="copyInvite">
          {{ inviteCopied ? 'Copied' : 'Copy' }}
        </button>
      </div>
    </section>

    <section v-if="canManageMembers" class="c11n-members" aria-label="Members">
      <h3 class="c11n-members-title">Members</h3>
      <p v-if="membersLoading" class="c11n-members-loading">Loading members…</p>
      <p v-if="membersError" class="c11n-members-error" role="alert">{{ membersError }}</p>
      <ul v-if="members.length" class="c11n-members-list">
        <li
          v-for="m in members"
          :key="m.id"
          class="c11n-member"
          :class="{ 'c11n-member-disabled': m.disabled }"
          :data-member-email="m.email"
        >
          <span class="c11n-member-email" :title="m.email">{{ m.email }}</span>
          <span class="c11n-member-role">{{ m.role }}</span>
          <span v-if="m.disabled" class="c11n-member-disabled-tag">revoked</span>
          <template v-if="canRevokeMember(m)">
            <template v-if="confirmingMemberId === m.id">
              <button
                class="c11n-btn c11n-member-revoke-confirm"
                type="button"
                :disabled="revokingMemberId === m.id"
                @click="revokeMember(m)"
              >
                {{ revokingMemberId === m.id ? 'Revoking…' : 'Confirm' }}
              </button>
              <button
                class="c11n-btn c11n-btn-ghost c11n-member-revoke-cancel"
                type="button"
                :disabled="revokingMemberId === m.id"
                @click="cancelRevoke"
              >
                Cancel
              </button>
            </template>
            <button
              v-else
              class="c11n-btn c11n-btn-ghost c11n-member-revoke"
              type="button"
              :disabled="!!revokingMemberId"
              @click="revokeMember(m)"
            >
              Revoke
            </button>
          </template>
        </li>
      </ul>
    </section>

    <div class="c11n-sidebar-tabs" role="tablist">
      <button
        class="c11n-sidebar-tab"
        :class="{ 'c11n-tab-on': tab === 'unresolved' }"
        type="button"
        role="tab"
        :aria-selected="tab === 'unresolved'"
        @click="tab = 'unresolved'"
      >
        Unresolved
      </button>
      <button
        class="c11n-sidebar-tab"
        :class="{ 'c11n-tab-on': tab === 'resolved' }"
        type="button"
        role="tab"
        :aria-selected="tab === 'resolved'"
        @click="tab = 'resolved'"
      >
        Resolved
      </button>
    </div>

    <p v-if="store.sidebarLoading" class="c11n-sidebar-loading">Loading…</p>
    <div v-else class="c11n-sidebar-list">
      <p v-if="groups.length === 0" class="c11n-sidebar-empty">
        No {{ tab }} comments yet
      </p>
      <section v-for="g in groups" :key="g.path" class="c11n-sidebar-group">
        <h3 class="c11n-sidebar-group-label">{{ g.label }}</h3>
        <div v-for="c in g.comments" :key="c.id" class="c11n-sidebar-row-wrap">
          <button
            class="c11n-sidebar-row"
            :class="{ 'c11n-orphan': isOrphan(c) }"
            type="button"
            @click="onRowClick(c)"
          >
            <span class="c11n-sidebar-row-body">
              <span v-if="c.seq" class="c11n-sidebar-row-seq">#{{ c.seq }}</span>
              {{ truncate(c.body) }}
            </span>
            <span class="c11n-sidebar-row-meta">
              <span class="c11n-sidebar-row-author">{{ displayName(c.authorName) }}</span>
              <span class="c11n-sidebar-row-date">{{ displayDate(c.created) }}</span>
              <span v-if="isOrphan(c)" class="c11n-orphan-flag">⚠ element not found</span>
            </span>
          </button>
          <button
            v-if="canReopen(c)"
            class="c11n-sidebar-reopen"
            type="button"
            :aria-label="`Reopen ${truncate(c.body)}`"
            :disabled="store.loading"
            @click="reopen(c)"
          >
            Reopen
          </button>
        </div>
      </section>
    </div>
  </aside>
</template>
