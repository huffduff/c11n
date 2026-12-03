<script setup lang="ts">
// Thread popover for the active comment: body + author + date, replies,
// reply box, resolve. Mounted fresh per thread (App keys it on
// activeCommentId), so this is the whole lifecycle: load replies, then
// position against the anchored element via @floating-ui/dom.
//
// The record is read from the store, and on a slow link the row click can
// land before the page's comment list has: the popover then mounts with
// nothing to show. Waiting on `comment` (not onMounted alone) means the click
// is never dropped — it opens as soon as its data is there.
import { computed, onMounted, ref, watch } from 'vue'
import { computePosition, flip, offset, shift } from '@floating-ui/dom'
import { useCommentsStore } from '../stores/comments'
import { useSessionStore } from '../stores/session'
import { canDelete, canResolve } from '../lib/permissions'
import { isImeComposing } from '../lib/keys'
import { resolveAnchor } from '../lib/anchor'
import { formatAnchorContext } from '../lib/context'
import { clampPanelPosition } from '../lib/layout'
import { paintableViewport } from '../lib/pins'
import { useIsMobileLayout, useKeyboardInset } from '../lib/viewport'
import type { AnchorMeta } from '../lib/anchor'
import type { CommentRec } from '../lib/types'

const EMPTY_META: AnchorMeta = { tag: '', text: '', rect: { x: 0, y: 0, width: 0, height: 0 } }

const store = useCommentsStore()
const session = useSessionStore()
const card = ref<HTMLElement | null>(null)
const replyBody = ref('')
const mobile = useIsMobileLayout()
const keyboardInset = useKeyboardInset()

// 6.6 edit/delete state. One editor at a time per thread: opening the comment
// editor cancels a reply editor and vice versa, so the popover keeps a single
// Save/Cancel pair on screen.
const editingComment = ref(false)
const commentDraft = ref('')
const editingReplyId = ref<string | null>(null)
const replyDraft = ref('')
/** Two-step delete: the first click arms, the second confirms. */
const confirmingCommentDelete = ref(false)
const confirmingReplyDeleteId = ref<string | null>(null)
/**
 * Local in-flight flags. The store's `loading` already flips synchronously, but
 * these keep Enter-to-save honest on its own: a held/duplicated Enter must not
 * issue a second PATCH while the first is unanswered.
 */
const savingCommentEdit = ref(false)
const savingReplyEdit = ref(false)
/** The edit textareas, so a failed save can put the caret back. */
const commentEditEl = ref<HTMLTextAreaElement | null>(null)
const replyEditEl = ref<HTMLTextAreaElement | null>(null)
/** The reply editor lives inside v-for, where a string ref becomes an array. */
function setReplyEditEl(el: unknown): void {
  replyEditEl.value = (el as HTMLTextAreaElement | null) ?? null
}

const comment = computed<CommentRec | null>(
  () => store.items.find((c) => c.id === store.activeCommentId) ?? null,
)
const replies = computed(() =>
  comment.value ? (store.replies.get(comment.value.id) ?? []) : [],
)

// 6.4: the reviewer's viewport/DPR/UA, captured at anchor time. Empty for a
// legacy comment that stored no context, in which case the line is hidden.
const contextLine = computed(() => formatAnchorContext(comment.value?.anchorMeta))
const rawUserAgent = computed(() => comment.value?.anchorMeta?.userAgent ?? '')

// ADR 0008: resolve/reopen is owner+team on any thread, client on its own,
// never the agent; delete is the owner on anyone's, everyone else on their own.
const isAuthor = computed(() => !!comment.value && comment.value.author === session.me?.id)
const mayResolve = computed(() => canResolve(session.me?.role, isAuthor.value))
const mayDelete = computed(() => canDelete(session.me?.role, isAuthor.value))
/** Edit is the author's alone (ADR 0008); the owner's extra right is Delete. */
const mayEdit = isAuthor

function isMyReply(r: { author: string }): boolean {
  return !!session.me && r.author === session.me.id
}

/** `editedAt` exists only when the backend rewrote the body (6.6). */
function wasEdited(r: { editedAt?: string }): boolean {
  return !!r.editedAt
}

/** Load this thread's replies once, then place the card against its anchor. */
async function ready() {
  const id = comment.value?.id
  if (!id) return
  await store.loadReplies(id)
  // Position after the replies are in, so the card's height (and therefore
  // flip/shift) is final; re-read `comment` because the store may have swapped
  // the record while the replies loaded.
  const c = comment.value
  if (c) await position(c)
}

// First paint: the record is normally already in the store.
onMounted(ready)
// …and when it is not (a row clicked before the page list landed), the click
// still opens the thread, just as soon as the record shows up.
watch(
  // By id, not by record identity: the store replaces the record on every
  // upsert (realtime echo, resolve) and neither should reload replies or jump
  // the card.
  () => comment.value?.id ?? null,
  () => ready(),
  // After the DOM patch: the card only exists once `comment` renders it.
  { flush: 'post' },
)

async function position(c: CommentRec) {
  if (!card.value) return
  // 6.7: on a phone the popover is a bottom sheet (CSS), not anchor-positioned.
  if (mobile.value) {
    card.value.style.left = ''
    card.value.style.top = ''
    return
  }
  // Re-resolve rather than reaching into PinLayer internals — same ladder,
  // same element. Orphaned threads keep the default (stylesheet) position.
  const reference = resolveAnchor({ selector: c.selector, meta: c.anchorMeta ?? EMPTY_META })
  if (!reference) return
  const { x, y } = await computePosition(reference, card.value, {
    placement: 'bottom-start',
    strategy: 'fixed',
    middleware: [offset(8), flip(), shift({ padding: 8 })],
  })
  if (!card.value) return
  const box = card.value.getBoundingClientRect()
  const vp = paintableViewport(document)
  const placed = clampPanelPosition(x, y, { width: box.width, height: box.height }, vp)
  card.value.style.left = `${placed.x}px`
  card.value.style.top = `${placed.y}px`
}

// Width changes while a thread is open: clear the desktop anchor position for
// the mobile sheet, and re-measure when going back.
watch(mobile, async (isMobile) => {
  const c = comment.value
  if (!c || !card.value) return
  if (isMobile) {
    card.value.style.left = ''
    card.value.style.top = ''
  } else {
    await position(c)
  }
})

function displayName(name?: string): string {
  return name || 'author'
}

function displayDate(created: string): string {
  const d = new Date(created.replace(' ', 'T'))
  return Number.isNaN(d.getTime()) ? created : d.toLocaleDateString()
}

async function submitReply() {
  const c = comment.value
  if (!c || !replyBody.value.trim()) return
  await store.addReply(c.id, replyBody.value)
  if (!store.error) replyBody.value = ''
}

function resolveThread() {
  const c = comment.value
  if (c) store.resolve(c.id) // closes the thread on success
}

function reopenThread() {
  const c = comment.value
  if (c) store.reopen(c.id)
}

function deleteThread() {
  const c = comment.value
  if (c) store.deleteComment(c.id) // closes the thread on success
}

// ---- Edit / delete own content (6.6, ADR 0008) ---------------------------

function startCommentEdit() {
  const c = comment.value
  if (!c) return
  editingReplyId.value = null
  confirmingCommentDelete.value = false
  commentDraft.value = c.body
  editingComment.value = true
}

function cancelCommentEdit() {
  editingComment.value = false
  commentDraft.value = ''
}

async function saveCommentEdit() {
  const c = comment.value
  const body = commentDraft.value.trim()
  if (!c || !body) return
  // In flight (double Enter, or another op): one PATCH per edit. The store's
  // `loading` is NOT part of this: it covers unrelated requests (a page
  // refresh, another thread), and Enter during one of those silently did
  // nothing while the editor stayed open. A real failure below keeps the
  // editor open and puts the caret back in the textarea, so retrying is one
  // Enter away.
  if (savingCommentEdit.value) return
  savingCommentEdit.value = true
  try {
    await store.editComment(c.id, body)
    if (!store.error) cancelCommentEdit()
    else commentEditEl.value?.focus()
  } finally {
    savingCommentEdit.value = false
  }
}

/**
 * Enter-to-save for the comment editor. `event.isComposing` / keyCode 229 means
 * the Enter is confirming an IME candidate list, not submitting — return
 * BEFORE preventDefault so the IME keeps its key. The inline `@keydown.enter`
 * modifier would preventDefault first, hence this handler.
 */
function onCommentEditEnter(event: KeyboardEvent) {
  if (isImeComposing(event)) return
  event.preventDefault()
  void saveCommentEdit()
}

function armCommentDelete() {
  if (confirmingCommentDelete.value) {
    confirmingCommentDelete.value = false
    deleteThread()
    return
  }
  editingComment.value = false
  editingReplyId.value = null
  confirmingReplyDeleteId.value = null
  confirmingCommentDelete.value = true
}

function cancelCommentDelete() {
  confirmingCommentDelete.value = false
}

function startReplyEdit(r: { id: string; body: string }) {
  editingComment.value = false
  confirmingCommentDelete.value = false
  confirmingReplyDeleteId.value = null
  editingReplyId.value = r.id
  replyDraft.value = r.body
}

function cancelReplyEdit() {
  editingReplyId.value = null
  replyDraft.value = ''
}

async function saveReplyEdit(commentId: string) {
  const id = editingReplyId.value
  const body = replyDraft.value.trim()
  if (!id || !body) return
  // Same single-PATCH rule as saveCommentEdit, and for the same reason it is
  // the local flag alone: `store.loading` also flips for unrelated requests.
  if (savingReplyEdit.value) return
  savingReplyEdit.value = true
  try {
    await store.editReply(commentId, id, body)
    if (!store.error) cancelReplyEdit()
    else replyEditEl.value?.focus()
  } finally {
    savingReplyEdit.value = false
  }
}

/** Enter-to-save for a reply editor: same IME and double-submit rules as above. */
function onReplyEditEnter(event: KeyboardEvent, commentId: string) {
  if (isImeComposing(event)) return
  event.preventDefault()
  void saveReplyEdit(commentId)
}

function armReplyDelete(id: string) {
  if (confirmingReplyDeleteId.value === id) {
    confirmingReplyDeleteId.value = null
    const c = comment.value
    if (c) store.deleteReply(c.id, id)
    return
  }
  editingComment.value = false
  editingReplyId.value = null
  confirmingCommentDelete.value = false
  confirmingReplyDeleteId.value = id
}

function cancelReplyDelete() {
  confirmingReplyDeleteId.value = null
}
</script>

<template>
  <div
    v-if="comment"
    ref="card"
    class="c11n-popover"
    :class="{ 'c11n-mobile-panel': mobile }"
    :style="{ '--c11n-kb-inset': `${keyboardInset}px` }"
  >
    <div class="c11n-popover-header">
      <span class="c11n-popover-author">
        <span v-if="comment.seq" class="c11n-popover-seq">#{{ comment.seq }}</span>
        {{ displayName(comment.authorName) }}
      </span>
      <span class="c11n-popover-date">{{ displayDate(comment.created) }}</span>
      <span v-if="wasEdited(comment)" class="c11n-edited">(edited)</span>
      <button
        class="c11n-popover-close"
        type="button"
        aria-label="Close thread"
        @click="store.closeThread()"
      >
        ×
      </button>
    </div>

    <div v-if="editingComment" class="c11n-edit">
      <textarea
        ref="commentEditEl"
        v-model="commentDraft"
        class="c11n-edit-textarea c11n-comment-edit-text"
        aria-label="Edit comment"
        rows="3"
        :readonly="savingCommentEdit"
        :aria-busy="savingCommentEdit"
        @keydown.esc="cancelCommentEdit"
        @keydown.enter.exact="onCommentEditEnter"
      />
      <div class="c11n-edit-actions">
        <button
          class="c11n-btn c11n-edit-save c11n-comment-edit-save"
          type="button"
          :disabled="savingCommentEdit || !commentDraft.trim()"
          @click="saveCommentEdit"
        >
          Save
        </button>
        <button
          class="c11n-btn c11n-btn-ghost c11n-edit-cancel c11n-comment-edit-cancel"
          type="button"
          :disabled="store.loading"
          @click="cancelCommentEdit"
        >
          Cancel
        </button>
      </div>
    </div>
    <p v-else class="c11n-popover-body">{{ comment.body }}</p>

    <p v-if="contextLine" class="c11n-context" :title="rawUserAgent">{{ contextLine }}</p>

    <ul v-if="replies.length" class="c11n-popover-replies">
      <li v-for="r in replies" :key="r.id" class="c11n-popover-reply">
        <template v-if="editingReplyId === r.id">
          <textarea
            :ref="setReplyEditEl"
            v-model="replyDraft"
            class="c11n-edit-textarea c11n-reply-edit-text"
            aria-label="Edit reply"
            rows="2"
            :readonly="savingReplyEdit"
            :aria-busy="savingReplyEdit"
            @keydown.esc="cancelReplyEdit"
            @keydown.enter.exact="onReplyEditEnter($event, comment.id)"
          />
          <div class="c11n-edit-actions">
            <button
              class="c11n-btn c11n-reply-edit-save"
              type="button"
              :disabled="savingReplyEdit || !replyDraft.trim()"
              @click="saveReplyEdit(comment.id)"
            >
              Save
            </button>
            <button
              class="c11n-btn c11n-btn-ghost c11n-reply-edit-cancel"
              type="button"
              :disabled="store.loading"
              @click="cancelReplyEdit"
            >
              Cancel
            </button>
          </div>
        </template>
        <template v-else>
          <span class="c11n-popover-author">{{ displayName(r.authorName) }}</span>
          <span class="c11n-popover-reply-body">{{ r.body }}</span>
          <span v-if="wasEdited(r)" class="c11n-edited">(edited)</span>
          <span v-if="isMyReply(r)" class="c11n-reply-actions">
            <button
              class="c11n-btn c11n-btn-ghost c11n-reply-edit"
              type="button"
              :disabled="store.loading"
              @click="startReplyEdit(r)"
            >
              Edit
            </button>
            <template v-if="confirmingReplyDeleteId === r.id">
              <button
                class="c11n-btn c11n-reply-delete-confirm"
                type="button"
                :disabled="store.loading"
                @click="armReplyDelete(r.id)"
              >
                Confirm
              </button>
              <button
                class="c11n-btn c11n-btn-ghost c11n-reply-delete-cancel"
                type="button"
                :disabled="store.loading"
                @click="cancelReplyDelete"
              >
                Cancel
              </button>
            </template>
            <button
              v-else
              class="c11n-btn c11n-btn-ghost c11n-reply-delete"
              type="button"
              :disabled="store.loading"
              @click="armReplyDelete(r.id)"
            >
              Delete
            </button>
          </span>
        </template>
      </li>
    </ul>

    <textarea
      v-model="replyBody"
      class="c11n-popover-reply-text"
      placeholder="Reply…"
      rows="2"
      :disabled="store.loading"
    />
    <p v-if="store.error" class="c11n-popover-error">{{ store.error }}</p>

    <div class="c11n-popover-actions">
      <button
        v-if="mayEdit && !editingComment"
        class="c11n-btn c11n-btn-ghost c11n-popover-edit"
        type="button"
        :disabled="store.loading"
        @click="startCommentEdit"
      >
        Edit
      </button>
      <template v-if="mayDelete && !editingComment">
        <template v-if="confirmingCommentDelete">
          <button
            class="c11n-btn c11n-popover-delete-confirm"
            type="button"
            :disabled="store.loading"
            @click="armCommentDelete"
          >
            Confirm delete
          </button>
          <button
            class="c11n-btn c11n-btn-ghost c11n-popover-delete-cancel"
            type="button"
            :disabled="store.loading"
            @click="cancelCommentDelete"
          >
            Cancel
          </button>
        </template>
        <button
          v-else
          class="c11n-btn c11n-btn-ghost c11n-popover-delete"
          type="button"
          :disabled="store.loading"
          @click="armCommentDelete"
        >
          Delete
        </button>
      </template>
      <button
        v-if="mayResolve && !comment.resolved"
        class="c11n-btn c11n-btn-ghost c11n-popover-resolve"
        type="button"
        :disabled="store.loading"
        @click="resolveThread"
      >
        Resolve
      </button>
      <button
        v-if="mayResolve && comment.resolved"
        class="c11n-btn c11n-btn-ghost c11n-popover-reopen"
        type="button"
        :disabled="store.loading"
        @click="reopenThread"
      >
        Reopen
      </button>
      <button
        class="c11n-btn c11n-reply-submit"
        type="button"
        :disabled="store.loading || !replyBody.trim()"
        @click="submitReply"
      >
        {{ store.loading ? 'Sending…' : 'Reply' }}
      </button>
    </div>
  </div>
</template>
