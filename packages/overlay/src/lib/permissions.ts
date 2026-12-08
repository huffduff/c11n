import type { Member, Role } from './types'

/**
 * The ADR 0008 matrix, as far as the overlay uses it.
 *
 * These are UI guards only: the PocketBase rules enforce the same cells
 * (server/internal/migrations/migrations.go), so hiding a
 * button is a courtesy, never the access control. An unknown role is treated
 * as no role — the overlay must not assume a capability from a missing field.
 */

/** Top-level comments: owner, team and client; the agent only replies. */
export function canComment(role: Role | undefined): boolean {
  return role !== undefined && role !== 'agent'
}

/** Resolve/reopen: owner and team any thread, a client only its own, never the agent. */
export function canResolve(role: Role | undefined, isAuthor: boolean): boolean {
  if (role === 'owner' || role === 'team') return true
  if (role === 'client') return isAuthor
  return false
}

/** Delete a comment: the owner may delete anyone's; everyone else their own. */
export function canDelete(role: Role | undefined, isAuthor: boolean): boolean {
  if (role === undefined) return false
  return role === 'owner' || isAuthor
}

/** See the roster and invite: owner and team. */
export function canManageMembers(role: Role | undefined): boolean {
  return role === 'owner' || role === 'team'
}

/**
 * The roles an inviter may hand out: team invites clients only, the owner
 * team/client/owner. `agent` is nobody's to invite by hand.
 */
export function invitableRoles(role: Role | undefined): Role[] {
  if (role === 'owner') return ['team', 'client', 'owner']
  if (role === 'team') return ['client']
  return []
}

/**
 * Revoke: ADR 0008's invite rows read as management rows. The owner manages
 * team/client/agent, team manages clients; nobody revokes an owner, themselves,
 * or an account that is already revoked.
 */
export function canRevoke(me: { id: string; role: Role } | null, member: Member): boolean {
  if (!me || member.disabled || member.id === me.id) return false
  if (me.role === 'owner') return member.role !== 'owner'
  if (me.role === 'team') return member.role === 'client'
  return false
}
