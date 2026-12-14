import type { CommentRec, Me, Member, Person, ReplyRec, Role } from '../types'

/** PocketBase records are loosely typed; the mappers read only what they need. */
export type PbRecord = { [key: string]: any }

/**
 * Every read, write and realtime subscription expands the author, so every
 * copy of a record the store holds carries the author's name.
 */
export const WITH_AUTHOR = { expand: 'author' }

const roleOf = (r: PbRecord): Role => (r.role as Role) ?? 'client'

export function toMe(r: PbRecord): Me {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    nameConfirmed: r.nameConfirmed === true,
    role: roleOf(r),
  }
}

/** A users record or an online-list entry. */
export function toPerson(r: PbRecord): Person {
  return { id: r.id, name: r.name || r.id, role: roleOf(r) }
}

export function toMember(r: PbRecord): Member {
  return {
    id: r.id,
    email: r.email ?? '',
    name: r.name || r.email || '',
    role: roleOf(r),
    disabled: !!r.disabled,
  }
}

/**
 * The author, from the expanded relation. Every member may view every user
 * (name and role only), and an author can't be deleted while their comments
 * exist, so the expand should always be there. If it is missing, show the
 * id: it identifies the author, unlike a placeholder.
 */
function toAuthor(r: PbRecord): Person {
  return toPerson(r.expand?.author ?? { id: r.author })
}

/** `project` is the slug to surface; the record itself holds the project id. */
export function toComment(r: PbRecord, project: string): CommentRec {
  return {
    id: r.id,
    seq: typeof r.seq === 'number' ? r.seq : undefined,
    project,
    path: r.path,
    selector: r.selector,
    // PocketBase returns json fields parsed, and the server refuses a comment
    // whose anchorMeta is incomplete (internal/hooks/records.go).
    anchorMeta: r.anchorMeta,
    body: r.body,
    author: toAuthor(r),
    resolved: !!r.resolved,
    created: r.created,
    updated: r.updated,
    editedAt: r.editedAt || undefined,
  }
}

export function toReply(r: PbRecord): ReplyRec {
  return {
    id: r.id,
    comment: r.comment,
    body: r.body,
    author: toAuthor(r),
    created: r.created,
    editedAt: r.editedAt || undefined,
  }
}
