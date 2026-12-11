import { defineStore } from 'pinia'
import { backend } from '../lib/backend'
import { canManageMembers, canRevoke, invitableRoles } from '../lib/permissions'
import { useSessionStore } from './session'
import type { InviteResult, Member, Person, Role } from '../lib/types'

/** How many other people the toolbar stack shows before a `+N` chip. */
export const STACK_LIMIT = 4

/**
 * People on this project: who is online (every role), and for owner/team the
 * roster, invites and revokes. The server pushes both lists (c11n/presence,
 * c11n/members), so the dialog never polls.
 */
export const usePeopleStore = defineStore('people', {
  state: () => ({
    online: [] as Person[],
    members: [] as Member[],
    membersLoading: false,
    membersError: null as string | null,
    /** Id of the member whose revoke is armed (first click), if any. */
    confirmingRevokeId: null as string | null,
    revokingId: null as string | null,
    inviteBusy: false,
    inviteError: null as string | null,
    inviteResult: null as InviteResult | null,
    dialogOpen: false,
    _unsubscribe: null as (() => void) | null,
  }),

  getters: {
    canManage(): boolean {
      return canManageMembers(useSessionStore().me?.role)
    },

    invitableRoles(): Role[] {
      return invitableRoles(useSessionStore().me?.role)
    },

    /** Everyone online except me, in the server's (name) order. */
    others(state): Person[] {
      const meId = useSessionStore().me?.id
      return state.online.filter((u) => u.id !== meId)
    },

    stack(): Person[] {
      return this.others.slice(0, STACK_LIMIT)
    },

    overflow(): number {
      return Math.max(0, this.others.length - STACK_LIMIT)
    },
  },

  actions: {
    /** Idempotent: one subscription while signed in. */
    start() {
      if (this._unsubscribe) return
      this._unsubscribe = backend.subscribePeople(
        {
          onPresence: (snapshot) => {
            this.online = snapshot.users
          },
          onMember: (member) => this.applyMember(member),
        },
        { members: this.canManage },
      )
    },

    stop() {
      this._unsubscribe?.()
      this._unsubscribe = null
      this.online = []
      this.members = []
      this.dialogOpen = false
    },

    canRevoke(member: Member): boolean {
      return canRevoke(useSessionStore().me, member)
    },

    /** Upsert a pushed roster row, keeping the list's role,email order. */
    applyMember(member: Member) {
      const i = this.members.findIndex((m) => m.id === member.id)
      if (i === -1) this.members.push(member)
      else this.members[i] = member
      this.members.sort((a, b) => a.role.localeCompare(b.role) || a.email.localeCompare(b.email))
      if (member.disabled && this.confirmingRevokeId === member.id) this.confirmingRevokeId = null
    },

    async loadMembers() {
      if (!this.canManage) return
      this.membersLoading = true
      this.membersError = null
      try {
        // A copy: applyMember sorts in place, and the array is the caller's.
        this.members = [...(await backend.listMembers())]
      } catch (err) {
        this.membersError = (err as Error).message || 'Could not load members'
      } finally {
        this.membersLoading = false
      }
    },

    openDialog() {
      this.dialogOpen = true
      this.inviteError = null
      this.inviteResult = null
      // The roster is pushed while the dialog is open, but a member the CLI
      // invited (out of process, no push) still shows up on the next open.
      void this.loadMembers()
    },

    closeDialog() {
      this.dialogOpen = false
      this.confirmingRevokeId = null
    },

    /** `name` is optional: blank lets the server derive one from the email. */
    async invite(email: string, role: Role, name = '') {
      this.inviteBusy = true
      this.inviteError = null
      this.inviteResult = null
      try {
        const trimmed = name.trim()
        this.inviteResult = trimmed
          ? await backend.invite(email.trim(), role, trimmed)
          : await backend.invite(email.trim(), role)
      } catch (err) {
        const status = (err as { status?: number } | null)?.status
        this.inviteError =
          status === 403
            ? 'Your role cannot invite that user.'
            : (err as Error).message || 'Invite failed, please try again'
      } finally {
        this.inviteBusy = false
      }
    },

    /** Two-step like delete: the first call arms, the second revokes. */
    async revoke(member: Member) {
      if (this.revokingId) return
      if (this.confirmingRevokeId !== member.id) {
        this.confirmingRevokeId = member.id
        return
      }
      this.revokingId = member.id
      this.membersError = null
      try {
        await backend.revokeMember(member.id)
        this.confirmingRevokeId = null
        // The push usually lands first; this covers a dropped stream.
        this.applyMember({ ...member, disabled: true })
      } catch (err) {
        const status = (err as { status?: number } | null)?.status
        this.membersError =
          status === 403
            ? 'Your role cannot revoke that member.'
            : (err as Error).message || 'Could not revoke the member'
      } finally {
        this.revokingId = null
      }
    },

    cancelRevoke() {
      this.confirmingRevokeId = null
    },
  },
})
