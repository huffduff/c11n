import type {
  Comment,
  CommentRec,
  InviteResult,
  Me,
  Member,
  PeopleHandlers,
  Person,
  PresenceSnapshot,
  RealtimeHandlers,
  ReplyRec,
  Role,
} from './types'

export type {
  Comment,
  CommentRec,
  InviteResult,
  Me,
  Member,
  PeopleHandlers,
  Person,
  PresenceSnapshot,
  RealtimeHandlers,
  ReplyRec,
  Role,
}

/**
 * Swappable data-access layer for the overlay. The UI only ever talks to
 * this interface; `createPocketBaseBackend` (`./pocketbase`) is the v1
 * implementation. A later Go swap reimplements these methods + SSE behind
 * `subscribe`.
 *
 * Identity is the proxy's, not the page's (ADR 0006): the backend never holds
 * a token, `me()` reads the session cookie through the proxy and `logout()`
 * clears that cookie before leaving for the sign-in page.
 */
export interface C11nBackend {
  /** The signed-in user, or null when the session cookie is gone/expired. */
  me(): Promise<Me | null>
  /** Clears the cookie (public route) and navigates to the sign-in page. */
  logout(): Promise<void>
  /**
   * Owner/team: mint a copy-link invite for `email` at `role`. `name` names a
   * NEW user (omitted: the server derives one); an existing user keeps theirs.
   */
  invite(email: string, role: Role, name?: string): Promise<InviteResult>
  /**
   * Set my display name and mark it confirmed. Resolves to the name as the
   * server stored it (trimmed, whitespace folded).
   */
  updateMyName(name: string): Promise<string>
  /**
   * Roll an ageing session onto a fresh full lifetime (6.9). `me()` calls it
   * when the server says the session is old; it never throws into the UI (a
   * failed renewal is just "try again on the next page load").
   */
  renew(): Promise<void>
  /** Owner/team: every member of the project, revoked ones included. */
  listMembers(): Promise<Member[]>
  /** Owner/team: end every session of one member and disable the account. */
  revokeMember(id: string): Promise<void>
  /**
   * Comments sorted by `created` asc. With `path`: the hot per-page query.
   * Without `path`: every comment in the project (sidebar listing) — any
   * replacement backend must honor both shapes.
   */
  listComments(project: string, path?: string): Promise<CommentRec[]>
  createComment(input: Comment): Promise<CommentRec>
  /** Author only (ADR 0008): rewrite the body. Everything else is immutable. */
  editComment(id: string, body: string): Promise<CommentRec>
  setResolved(id: string, resolved: boolean): Promise<void>
  /** Owner (any comment) or author (own). The rules answer the same question. */
  deleteComment(id: string): Promise<void>
  listReplies(commentId: string): Promise<ReplyRec[]>
  createReply(commentId: string, body: string): Promise<ReplyRec>
  /** Author only: rewrite a reply's body. */
  editReply(id: string, body: string): Promise<ReplyRec>
  /** Author only: delete a reply; the thread (and its other replies) stay. */
  deleteReply(id: string): Promise<void>
  subscribe(project: string, handlers: RealtimeHandlers): () => void
  /**
   * Who is online (every role) and, with `members`, roster changes (owner/team;
   * the server refuses the topic to anyone else).
   */
  subscribePeople(handlers: PeopleHandlers, options: { members: boolean }): () => void
}
