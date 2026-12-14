import type { C11nBackend } from './api'
import { createPocketBaseBackend } from './pocketbase'

// The single shared backend instance. All data access in the overlay goes
// through this facade, never through createPocketBaseBackend directly.
let impl: C11nBackend = createPocketBaseBackend()

/**
 * Stable facade over the current backend implementation. Consumers import
 * `backend` once; tests can swap the implementation underneath it with
 * `setBackend` without touching module caches.
 */
export const backend: C11nBackend = {
  me: () => impl.me(),
  logout: () => impl.logout(),
  // Arity-preserving like listComments: no name means "derive it".
  invite: (email, role, name) =>
    name === undefined ? impl.invite(email, role) : impl.invite(email, role, name),
  updateMyName: (name) => impl.updateMyName(name),
  renew: () => impl.renew(),
  listMembers: () => impl.listMembers(),
  revokeMember: (id) => impl.revokeMember(id),
  // Arity-preserving: an omitted path must reach the impl as an omitted
  // argument (project-wide sidebar query), not an explicit undefined.
  listComments: (project, path) =>
    path === undefined ? impl.listComments(project) : impl.listComments(project, path),
  createComment: (input) => impl.createComment(input),
  editComment: (id, body) => impl.editComment(id, body),
  setResolved: (id, resolved) => impl.setResolved(id, resolved),
  deleteComment: (id) => impl.deleteComment(id),
  listReplies: (commentId) => impl.listReplies(commentId),
  createReply: (commentId, body) => impl.createReply(commentId, body),
  editReply: (id, body) => impl.editReply(id, body),
  deleteReply: (id) => impl.deleteReply(id),
  subscribe: (project, handlers) => impl.subscribe(project, handlers),
  subscribePeople: (handlers, options) => impl.subscribePeople(handlers, options),
}

/** Test hook: replace the underlying backend implementation. */
export function setBackend(b: C11nBackend): void {
  impl = b
}
