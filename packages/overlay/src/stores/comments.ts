import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { backend } from '../lib/backend'
import { PROJECT } from '../lib/project'
import { resolveAnchor } from '../lib/anchor'
import type { Anchor } from '../lib/anchor'
import type { CommentRec, ReplyRec } from '../lib/types'

export type CommentMode = 'off' | 'pick'

/** A comment whose anchor resolved to a live element on this page. */
export interface ResolvedPin {
  comment: CommentRec
  el: Element
}


/**
 * How many realtime-deleted ids the store remembers. Only needs to outlive an
 * in-flight create (seconds), so a small ring is enough; it must not grow for
 * the life of a long session.
 */
const DELETED_IDS_LIMIT = 200


/**
 * Comments for the current page + the comment-mode state machine.
 *
 * Mode lifecycle: `off` → enterPickMode → `pick` → (element clicked)
 * beginCompose(anchor) → composer shows while `pendingAnchor` is set →
 * saveComment exits pick mode; cancelCompose only discards the anchor and
 * stays in `pick` so the user can immediately pick another element.
 */
export const useCommentsStore = defineStore('comments', () => {
    /**
     * All loaded comments. Primarily the current path's list (setPath), but
     * realtime upserts may add cross-path records — every consumer getter
     * filters on currentPath, so never iterate this raw for per-page UI.
     */
    const items = ref<CommentRec[]>([]);
    const currentPath = ref('');
    const mode = ref<CommentMode>('off');
    const pendingAnchor = ref<Anchor | null>(null);
    const loading = ref(false);
    const error = ref<string | null>(null);
    /** Comment whose thread popover is open, if any. */
    const activeCommentId = ref<string | null>(null);
    /** Monotonic token so stale listComments responses can be discarded. */
    const _pathToken = ref(0);
    /** Same pattern for the project-wide sidebar fetch. */
    const _sidebarToken = ref(0);
    /** Per-comment reply cache, filled lazily by loadReplies. */
    const replies = ref(new Map<string, ReplyRec[]>());

    /**
     * Unresolved comments on the current path whose anchors no longer match
     * any element. Refreshed by resolvePins(); consumed by the sidebar
     * ("element not found", Task 12).
     */
    const orphans = ref<CommentRec[]>([]);

    /** Sidebar visibility. UI-ish, but one flag doesn't warrant its own store. */
    const sidebarOpen = ref(false);
    /**
     * Project-wide comment list (every page): loaded at sign-in for the
     * toolbar's total, reloaded whenever the sidebar opens, and patched by
     * realtime in between.
     */
    const sidebarComments = ref<CommentRec[]>([]);
    const sidebarLoading = ref(false);
    /** Realtime teardown fn; null when not subscribed (also the re-entry guard). */
    const _unsubRealtime = ref<(() => void) | null>(null);
    /**
     * Ids we saw a realtime delete for, bounded (see rememberDeleted). A
     * create's HTTP response can land after the delete echo of the same row;
     * without this, the upsert resurrects a record that is gone server-side.
     */
    const deletedIds = ref(new Set<string>());

    const unresolvedForCurrentPath = computed((): CommentRec[] => {
        return items.value.filter((c) => c.path === currentPath.value && !c.resolved);
    });

    const resolvedForCurrentPath = computed((): CommentRec[] => {
        return items.value.filter((c) => c.path === currentPath.value && c.resolved);
    });

    /** Default view: unresolved comments on the current page. */
    const forCurrentPath = unresolvedForCurrentPath;

    const unresolvedCount = computed(() => unresolvedForCurrentPath.value.length);

    /**
     * Unresolved comments across the project. Counted over the project list
     * merged with this page's list by id, so it can never be lower than
     * `unresolvedCount` (e.g. before the project list has loaded, or when its
     * fetch failed).
     */
    const unresolvedTotal = computed(() => {
        const byId = new Map<string, CommentRec>();
        for (const c of sidebarComments.value) byId.set(c.id, c);
        for (const c of items.value) byId.set(c.id, c);
        let n = 0;
        for (const c of byId.values()) if (!c.resolved) n++;
        return n;
    });


        /**
         * Switch page identity and (re)load its comments.
         *
         * Guards:
         * - request token: out-of-order responses from rapid navigations must
         *   not clobber newer state (slow /a response landing after /b's).
         * - abandons any in-progress compose/thread: their anchors belong to
         *   the page we just left; saving them here would persist a comment on
         *   the wrong path (review issue #2, Task 10).
         */
        async function setPath(path: string) {
            if (pendingAnchor.value) pendingAnchor.value = null;
            if (mode.value === 'pick') mode.value = 'off';
            activeCommentId.value = null

            const token = ++_pathToken.value;
            currentPath.value = path;
            loading.value = true;
            error.value = null;
            try {
                const newItems = await backend.listComments(PROJECT, path);
                if (token !== _pathToken.value) return // stale response — ignore
                items.value = newItems
            } catch {
                if (token !== _pathToken.value) return
                items.value = []
                error.value = 'Could not load comments'
            } finally {
                if (token === _pathToken.value) loading.value = false
            }
        }

        function enterPickMode() {
            mode.value = 'pick';
        }

        function exitPickMode() {
            mode.value = 'off';
            pendingAnchor.value = null;
        }

        /** An element was picked: hold its anchor while the composer is open. */
        function beginCompose(anchor: Anchor) {
            pendingAnchor.value = anchor
        }

        /** Discard the draft but stay in pick mode for another attempt. */
        function cancelCompose() {
            pendingAnchor.value = null
        }

        async function saveComment(body: string) {
            if (!pendingAnchor.value) return;
            loading.value = true;
            error.value = null;
            try {
                const { selector, meta: anchorMeta } = pendingAnchor.value;
                const rec = await backend.createComment({
                    project: PROJECT,
                    path: currentPath.value,
                    selector,
                    anchorMeta,
                    body,
                });
                // Same identity as the realtime echo (B4): whichever lands second is
                // an update, not a second record — two entries render two pins.
                upsertFromRealtime(rec);
                upsertSidebarComment(rec);
                pendingAnchor.value = null;
                mode.value = 'off';
            } catch {
                // Keep pendingAnchor so the user can retry without re-picking.
                error.value = 'Could not save comment';
            } finally {
                loading.value = false;
            }
        }

        // Realtime hooks (wired by startRealtime, Task 12).
        /**
         * Record a realtime delete. Upserts skip these ids: the create's HTTP
         * response can land after the delete echo of the same row, and upserting
         * it blindly would render a comment (or reply) that no longer exists.
         * Bounded — an in-flight create needs a few seconds of memory, not a log.
         */
        function rememberDeleted(id: string) {
            deletedIds.value.add(id);
            while (deletedIds.value.size > DELETED_IDS_LIMIT) {
                const oldest = deletedIds.value.values().next().value;
                if (oldest === undefined) break;
                deletedIds.value.delete(oldest);
            }
        }

        /** Upsert by id: the HTTP response and the realtime echo are one record. */
        function upsertFromRealtime(rec: CommentRec) {
            if (deletedIds.value.has(rec.id)) return;
            const i = items.value.findIndex((c) => c.id === rec.id);
            if (i === -1) items.value.push(rec);
            else items.value[i] = rec;
        }

        function removeFromRealtime(id: string) {
            items.value = items.value.filter((c) => c.id !== id);
            // A comment's replies are cascade-deleted server-side; drop the cached
            // page too, or reopening a thread by id could still render them.
            replies.value.delete(id);
        }

        /** Project-wide list: upsert by id, so echoes never duplicate a row. */
        function upsertSidebarComment(rec: CommentRec) {
            if (deletedIds.value.has(rec.id)) return;
            const i = sidebarComments.value.findIndex((c) => c.id === rec.id);
            if (i === -1) sidebarComments.value.push(rec);
            else sidebarComments.value[i] = rec;
        }

        // ------------------------------------------------------------------
        // Sidebar (Task 12)
        // ------------------------------------------------------------------

        function toggleSidebar() {
            sidebarOpen.value = !sidebarOpen.value;
        }

        /**
         * Load the project-wide comment list (path omitted → all pages).
         * Same stale-response token pattern as setPath: rapid close/reopen must
         * not let an out-of-order response clobber the newer list.
         */
        async function loadSidebar() {
            const token = ++_sidebarToken.value;
            sidebarLoading.value = true;
            try {
                const list = await backend.listComments(PROJECT);
                if (token !== _sidebarToken.value) return;
                sidebarComments.value = list;
            } catch {
                if (token !== _sidebarToken.value) return;
                error.value = 'Could not load comments';
            } finally {
                if (token === _sidebarToken.value) sidebarLoading.value = false;
            }
        }

        // ------------------------------------------------------------------
        // Realtime (Task 12)
        // ------------------------------------------------------------------

        /**
         * Subscribe to live comment/reply events for PROJECT. Idempotent: a
         * second call while subscribed is a no-op (`_unsubRealtime` is the guard).
         *
         * The replies stream is project-UNSCOPED (documented backend deviation:
         * replies carry no project field), so reply events are filtered here:
         * only threads already in the replies cache are patched.
         */
        function startRealtime() {
            if (_unsubRealtime.value) return;

            const onCommentUpsert = (rec: CommentRec) => {
                upsertFromRealtime(rec);
                upsertSidebarComment(rec);
            };

            _unsubRealtime.value = backend.subscribe(PROJECT, {
                onCommentCreate: onCommentUpsert,
                onCommentUpdate: onCommentUpsert,
                onCommentDelete: (rec) => {
                    rememberDeleted(rec.id);
                    removeFromRealtime(rec.id)
                    sidebarComments.value = sidebarComments.value.filter((c) => c.id !== rec.id)
                },
                onReplyCreate: (reply) => {
                    const cached = replies.value.get(reply.comment);
                    if (!cached) return; // unknown thread — unscoped stream, ignore
                    // Same upsert as addReply: whichever of echo/HTTP lands second is
                    // an update, so our own reply never renders twice.
                    upsertReply(reply.comment, reply);
                },
                onReplyUpdate: (reply) => {
                    const cached = replies.value.get(reply.comment);
                    if (!cached) return;
                    upsertReply(reply.comment, reply);
                },
                onReplyDelete: (reply) => {
                    // Recorded before the cache check: an unknown thread must still
                    // remember the id, or a create response can add the deleted reply.
                    rememberDeleted(reply.id);
                    const cached = replies.value.get(reply.comment);
                    if (!cached) return;
                    replies.value.set(
                        reply.comment,
                        cached.filter((r) => r.id !== reply.id),
                    );
                }
            });
        }

        /** Tear down the realtime subscription. Safe to call repeatedly. */
        function stopRealtime() {
            _unsubRealtime.value?.();
            _unsubRealtime.value = null;
        }

        /**
         * Resolve every unresolved comment on the current path back to a live
         * element. A METHOD, not a getter: resolveAnchor reads the live DOM, and
         * DOM reads don't belong inside reactive getters (they'd re-run on every
         * access and are invisible to Vue's dependency tracking anyway). PinLayer
         * calls this when items/path change.
         *
         * Ordering is created-asc so pin numbering stays stable. Comments whose
         * anchor no longer matches are orphaned (surfaced in the sidebar as
         * "element not found").
         */
        function resolvePins(): { pinned: ResolvedPin[]; orphaned: CommentRec[] } {
            const ordered = [...unresolvedForCurrentPath.value].sort((a, b) => {
                if (a.seq !== undefined && b.seq !== undefined) {
                    return a.seq - b.seq;
                }
                if (a.seq !== undefined) return -1;
                if (b.seq !== undefined) return 1;
                return a.created < b.created ? -1 : a.created > b.created ? 1 : 0;
            });
            const pinned: ResolvedPin[] = [];
            const orphaned: CommentRec[] = [];
            for (const comment of ordered) {
                const el = resolveAnchor({ selector: comment.selector, meta: comment.anchorMeta });
                if (el) pinned.push({ comment, el });
                else orphaned.push(comment);
            }
            orphans.value = orphaned;
            return { pinned, orphaned };
        }

        // Thread popover state.
        function openThread(id: string) {
            activeCommentId.value = id;
        }

        function closeThread() {
            activeCommentId.value = null
        }

        /** Fetch a thread's replies once; later calls hit the cache. */
        async function loadReplies(commentId: string) {
            if (replies.value.has(commentId)) return;
            try {
                replies.value.set(commentId, await backend.listReplies(commentId));
            } catch {
                error.value = 'Could not load replies';
            }
        }

        async function addReply(commentId: string, body: string) {
            loading.value = true;
            error.value = null;
            try {
                const rec = await backend.createReply(commentId, body);
                // Upsert, not append: the realtime echo of this reply may have landed
                // first, and a push would render the same reply twice (B5). If a
                // delete for it beat this response, don't resurrect it either.
                if (deletedIds.value.has(rec.id)) return;
                if (replies.value.has(commentId)) upsertReply(commentId, rec);
                else replies.value.set(commentId, [rec]);
            } catch {
                error.value = 'Could not save reply';
            } finally {
                loading.value = false;
            }
        }

        /**
         * Upsert one reply into a thread's cache, replacing the array so every
         * consumer of `replies.get(id)` re-renders. Unknown threads stay unknown:
         * the reply stream is project-unscoped, so only cached threads are patched.
         */
        function upsertReply(commentId: string, reply: ReplyRec) {
            if (!replies.value.has(commentId)) return;
            if (deletedIds.value.has(reply.id)) return;
            const next = [...replies.value.get(commentId)!];
            const i = next.findIndex((r) => r.id === reply.id);
            if (i === -1) next.push(reply);
            else next[i] = reply;
            replies.value.set(commentId, next);
        }

        /** Mark resolved in place — PinLayer drops the pin reactively. */
        async function resolve(commentId: string) {
            await setThreadResolved(commentId, true);
        }

        /** Reopen (ADR 0008): owner/team any thread, client own, never the agent. */
        async function reopen(commentId: string) {
            await setThreadResolved(commentId, false);
        }

        /**
         * Resolve and reopen are the same PATCH with a different value. Update
         * both the per-page list and the project-wide sidebar copy, so the row
         * moves between tabs even when the realtime echo is slow or absent (unit
         * tests, or a dropped subscription).
         */
        async function setThreadResolved(commentId: string, resolved: boolean) {
            error.value = null;
            loading.value = true; // disables the button; prevents double-fire
            try {
                await backend.setResolved(commentId, resolved);
                const item = items.value.find((c) => c.id === commentId);
                if (item) item.resolved = resolved;
                const row = sidebarComments.value.find((c) => c.id === commentId);
                if (row) row.resolved = resolved;
                // Resolving closes the thread; reopening leaves the cursor where it is
                // (the reviewer is looking at the row they just reopened).
                if (resolved && activeCommentId.value === commentId) activeCommentId.value = null;
            } catch {
                error.value = resolved ? 'Could not resolve comment' : 'Could not reopen comment';
            } finally {
                loading.value = false;
            }
        }

        /**
         * Rewrite a comment body (author only; ADR 0008). The upsert covers both
         * the local lists and the realtime echo of the same update, so the row
         * never renders twice. `editedAt` comes back from the backend, which is
         * the only thing that decides whether the badge shows.
         */
        async function editComment(commentId: string, body: string) {
            error.value = null;
            loading.value = true;
            try {
                const rec = await backend.editComment(commentId, body);
                upsertFromRealtime(rec);
                upsertSidebarComment(rec);
            } catch {
                error.value = 'Could not save edit';
            } finally {
                loading.value = false;
            }
        }

        /** Rewrite a reply body (author only). Same upsert rules as addReply. */
        async function editReply(commentId: string, replyId: string, body: string) {
            error.value = null;
            loading.value = true;
            try {
                const rec = await backend.editReply(replyId, body);
                upsertReply(commentId, rec);
            } catch {
                error.value = 'Could not save edit';
            } finally {
                loading.value = false;
            }
        }

        /**
         * Delete one reply (author only). The thread stays — only the parent
         * comment cascades. The id is remembered before the local removal for the
         * same in-flight-echo reason as deleteComment.
         */
        async function deleteReply(commentId: string, replyId: string) {
            error.value = null;
            loading.value = true;
            try {
                await backend.deleteReply(replyId);
                rememberDeleted(replyId);
                const cached = replies.value.get(commentId);
                if (cached) replies.value.set(commentId, cached.filter((r) => r.id !== replyId));
            } catch {
                error.value = 'Could not delete reply';
            } finally {
                loading.value = false;
            }
        }

        /**
         * Delete a comment (owner: anyone's; everyone else: their own). Replies
         * cascade server-side. The id is remembered as deleted before the local
         * removal so a realtime create/update echo still in flight cannot resurrect
         * the row.
         */
        async function deleteComment(commentId: string) {
            error.value = null;
            loading.value = true;
            try {
                await backend.deleteComment(commentId);
                rememberDeleted(commentId);
                removeFromRealtime(commentId);
                replies.value.delete(commentId);
                sidebarComments.value = sidebarComments.value.filter((c) => c.id !== commentId);
                if (activeCommentId.value === commentId) activeCommentId.value = null;
            } catch {
                error.value = 'Could not delete comment';
            } finally {
                loading.value = false;
            }
        }

    return {
        setPath, // App.vue
        startRealtime, // App.vue
        exitPickMode, // App.vue, Toolbar.vue
        stopRealtime, // App.vue
        sidebarOpen, // App.vue, PinLayer.vue, Toolbar.vue
        loadSidebar, // App.vue
        pendingAnchor, // App.vue
        cancelCompose, // App.vue, Composer.vue
        mode, // App.vue, Toolbar.vue
        enterPickMode, // App.vue, Toolbar.vue
        beginCompose, // App.vue
        activeCommentId, // App.vue, ThreadPopover.vue

        resolvePins, // PinLayer.vue
        items, // PinLayer.vue, ThreadPopover.vue
        currentPath, // PinLayer.vue, Sidebar.vue
        openThread, // PinLayer.vue, Sidebar.vue

        sidebarComments, // Sidebar.vue
        orphans, // Sidebar.vue
        reopen, // Sidebar.vue, ThreadPopover.vue
        toggleSidebar, // Sidebar.vue, Toolbar.vue
        sidebarLoading, // Sidebar.vue
        loading, // Sidebar.vue, Composer.vue, ThreadPopover.vue

        unresolvedCount, // Toolbar.vue
        unresolvedTotal, // Toolbar.vue

        saveComment, // Composer.vue
        error, // Composer.vue, ThreadPopover.vue

        replies, // ThreadPopover.vue
        loadReplies, // ThreadPopover.vue
        addReply, // ThreadPopover.vue
        resolve, // ThreadPopover.vue
        deleteComment, // ThreadPopover.vue
        editComment, // ThreadPopover.vue
        editReply, // ThreadPopover.vue
        deleteReply, // ThreadPopover.vue
        closeThread, // ThreadPopover.vue

        // for tests only
        rememberDeleted,
        deletedIds,
        unresolvedForCurrentPath,
        resolvedForCurrentPath,
        forCurrentPath,
        upsertFromRealtime,
        removeFromRealtime,
    };
});
