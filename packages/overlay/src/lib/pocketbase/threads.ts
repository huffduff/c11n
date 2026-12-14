import type { C11nBackend } from '../api'
import type { Client } from './client'
import { toComment, toReply, WITH_AUTHOR, type PbRecord } from './mappers'
import type { Projects } from './projects'
import type { Session } from './session'

type Threads = Pick<
  C11nBackend,
  | 'listComments'
  | 'createComment'
  | 'editComment'
  | 'setResolved'
  | 'deleteComment'
  | 'listReplies'
  | 'createReply'
  | 'editReply'
  | 'deleteReply'
>


/** Comments and their replies: plain collection CRUD through the SDK. */
export function threads(client: Client, session: Session, projects: Projects): Threads {
  const { pb, call } = client
  const comments = () => pb.collection('comments')
  const replies = () => pb.collection('replies')
  const comment = (r: PbRecord) => toComment(r, projects.slugOf(r.project))

  return {
    async listComments(project, path) {
      const projectId = await projects.idOf(project)
      // No path: the project-wide sidebar list. A path: the per-page load.
      const filter =
        path === undefined
          ? pb.filter('project = {:projectId}', { projectId })
          : pb.filter('project = {:projectId} && path = {:path}', { projectId, path })
      const records = await call(() =>
        comments().getFullList({
          filter,
          sort: 'created',
          ...WITH_AUTHOR,
          // The SDK's automatic cancel key is method+path, ignoring the query.
          // The per-page list and the sidebar list share both, so whenever
          // both are in flight one aborts the other: the page kept no pins
          // until a reload. A key per query leaves "ignore this stale answer"
          // to the store's own path/sidebar tokens.
          requestKey: `c11n:comments:${path ?? '*'}`,
        }),
      )
      return records.map((r) => toComment(r, project))
    },

    async createComment(input) {
      const me = session.require()
      const projectId = await projects.idOf(input.project)
      const rec = await call(() =>
        comments().create({ ...input, project: projectId, author: me.id }, WITH_AUTHOR),
      )
      return toComment(rec, input.project)
    },

    async editComment(id, body) {
      return comment(await call(() => comments().update(id, { body }, WITH_AUTHOR)))
    },

    async setResolved(id, resolved) {
      await call(() => comments().update(id, { resolved }))
    },

    async deleteComment(id) {
      // Replies cascade server-side (`replies.comment` is cascadeDelete).
      await call(() => comments().delete(id))
    },

    async listReplies(commentId) {
      const records = await call(() =>
        replies().getFullList({
          filter: pb.filter('comment = {:commentId}', { commentId }),
          sort: 'created',
          ...WITH_AUTHOR,
          // Same collision as listComments: two threads opened in quick
          // succession would cancel the first one's fetch.
          requestKey: `c11n:replies:${commentId}`,
        }),
      )
      return records.map(toReply)
    },

    async createReply(commentId, body) {
      const me = session.require()
      return toReply(
        await call(() => replies().create({ comment: commentId, body, author: me.id }, WITH_AUTHOR)),
      )
    },

    async editReply(id, body) {
      return toReply(await call(() => replies().update(id, { body }, WITH_AUTHOR)))
    },

    async deleteReply(id) {
      await call(() => replies().delete(id))
    },
  }
}
