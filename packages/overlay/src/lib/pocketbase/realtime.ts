import type { UnsubscribeFunc } from 'pocketbase'
import type { C11nBackend } from '../api'
import type { CommentRec, ReplyRec } from '../types'
import type { Client } from './client'
import { toComment, toMember, toPerson, toReply, WITH_AUTHOR, type PbRecord } from './mappers'
import type { Projects } from './projects'

/** c11n's own realtime topics (internal/hooks/realtime.go). */
const TOPIC_PRESENCE = 'c11n/presence'
const TOPIC_MEMBERS = 'c11n/members'

type Realtime = Pick<C11nBackend, 'subscribe' | 'subscribePeople'>
type Listener<T> = ((rec: T) => void) | undefined

/** Route a record event to the handler for its action. */
function byAction<T>(create: Listener<T>, update: Listener<T>, remove: Listener<T>) {
  const on: Record<string, Listener<T>> = { create, update, delete: remove }
  return (action: string, rec: T) => on[action]?.(rec)
}

/**
 * Subscriptions resolve asynchronously, but `C11nBackend` hands back a sync
 * stop function. This collects the pending unsubscribers so stopping works
 * at any point, even before a subscription has landed. A failed subscribe is
 * logged, not thrown: realtime is an enhancement, and the overlay keeps
 * working without it.
 */
function subscriptions() {
  const pending: Promise<UnsubscribeFunc>[] = []
  return {
    add(subscription: Promise<UnsubscribeFunc>, what: string) {
      subscription.catch((err) => console.warn(`c11n: ${what} subscribe failed`, err))
      pending.push(subscription)
    },
    stopAll() {
      for (const subscription of pending) {
        subscription.then((stop) => stop()).catch(() => {
          // Never subscribed, or already disconnected.
        })
      }
    },
  }
}

export function realtime(client: Client, projects: Projects): Realtime {
  const { pb } = client

  return {
    subscribe(project, handlers) {
      const subs = subscriptions()
      // Stopping before the slug lookup lands must prevent the subscribe.
      let stopped = false

      const onComment = byAction<CommentRec>(
        handlers.onCommentCreate,
        handlers.onCommentUpdate,
        handlers.onCommentDelete,
      )
      const onReply = byAction<ReplyRec>(
        handlers.onReplyCreate,
        handlers.onReplyUpdate,
        handlers.onReplyDelete,
      )

      projects
        .idOf(project)
        .then((projectId) => {
          if (stopped) return
          // Filters apply server-side, per subscriber, and so does the author
          // expand: a live event carries the name exactly like a list does.
          subs.add(
            pb.collection('comments').subscribe(
              '*',
              (e) => {
                // The server filter already scopes to the project; this guard
                // is belt and braces.
                if (e.record.project !== projectId) return
                onComment(e.action, toComment(e.record, project))
              },
              { filter: pb.filter('project = {:projectId}', { projectId }), ...WITH_AUTHOR },
            ),
            'comments',
          )
          // Replies carry no project field (it lives on the parent comment),
          // so the scope goes through the relation. PocketBase applies the
          // traversal server-side (e2e/specs/realtime-scope.spec.ts); without
          // it every user would receive every reply body on the server.
          subs.add(
            pb.collection('replies').subscribe(
              '*',
              (e) => onReply(e.action, toReply(e.record)),
              { filter: pb.filter('comment.project = {:projectId}', { projectId }), ...WITH_AUTHOR },
            ),
            'replies',
          )
        })
        .catch((err) => console.warn('c11n: project lookup failed, realtime disabled', err))

      return () => {
        stopped = true
        subs.stopAll()
      }
    },

    subscribePeople(handlers, { members }) {
      const subs = subscriptions()

      // The server answers a presence subscription with the current list and
      // re-sends the whole list on every change. Sends are asynchronous, so an
      // older snapshot can arrive after a newer one: keep the highest version.
      let latest = -1
      subs.add(
        pb.realtime.subscribe(TOPIC_PRESENCE, (data: PbRecord) => {
          const version = typeof data.version === 'number' ? data.version : 0
          if (version < latest) return
          latest = version
          const users = Array.isArray(data.users) ? data.users.map(toPerson) : []
          handlers.onPresence?.({ version, users })
        }),
        'presence',
      )

      // Owner/team only: the server refuses the topic to anyone else.
      if (members) {
        subs.add(
          pb.realtime.subscribe(TOPIC_MEMBERS, (data: PbRecord) => {
            if (data.member) handlers.onMember?.(toMember(data.member))
          }),
          'members',
        )
      }

      return () => subs.stopAll()
    },
  }
}
