import type { AnchorMeta } from './anchor'

/** ADR 0008 roles. */
export type Role = 'owner' | 'team' | 'client' | 'agent'

/** A project member, as GET /api/c11n/members returns it (6.9). */
export interface BaseMember {
  id: string
  email: string
  name: string
  role: Role
  /** False until the person has chosen or kept their name (first sign-in). */
  nameConfirmed: boolean
  /** Revoked accounts stay listed until re-invited. */
  disabled: boolean
}

export type Member = Omit<BaseMember, 'nameConfirmed'>;

/** A row of the People dialog: a member, and whether they are online now. */
export type RosterEntry = Member & { online: boolean };
/**
 * Who wrote something. Every user has a display name (the server derives one
 * from the email until the person picks their own), and every comment and
 * reply is read with its author expanded.
 */
export type Person = Pick<BaseMember, 'id' | 'name' | 'role'>;

/** The signed-in user, as exposed to the UI. */
export type Me = Omit<BaseMember, 'disabled'>;

/** What POST /api/c11n/invite returns (copy-link MVP, ADR 0006). */
export interface InviteResult {
  link: string
  expiresAt: string
}

/**
 * The whole online list, as the server sends it on every change. `version`
 * orders snapshots: delivery is asynchronous, so a client keeps the newest.
 */
export interface PresenceSnapshot {
  version: number
  users: Person[]
}

/** Payload for creating a comment; author is injected by the backend. */
export interface Comment {
  project: string
  path: string
  selector: string
  anchorMeta: AnchorMeta
  body: string
}

/** A comment record as stored in the backend, mapped for the UI. */
export interface CommentRec extends Comment {
  id: string
  seq?: number
  author: Person
  resolved: boolean
  created: string
  updated: string
  /** Set by the backend only when `body` was rewritten (6.6). */
  editedAt?: string
}

/** A reply on a comment thread. */
export interface ReplyRec {
  id: string
  comment: string
  body: string
  author: Person
  created: string
  /** Set by the backend only when `body` was rewritten (6.6). */
  editedAt?: string
}

/** Realtime event callbacks; each receives the already-mapped record. */
export interface RealtimeHandlers {
  onCommentCreate?: (comment: CommentRec) => void
  onCommentUpdate?: (comment: CommentRec) => void
  onCommentDelete?: (comment: CommentRec) => void
  onReplyCreate?: (reply: ReplyRec) => void
  onReplyUpdate?: (reply: ReplyRec) => void
  onReplyDelete?: (reply: ReplyRec) => void
}

/** c11n's own topics, next to the collection events on the same stream. */
export interface PeopleHandlers {
  onPresence?: (snapshot: PresenceSnapshot) => void
  /** One roster row each time it changes. */
  onMember?: (member: Member) => void
}
