import { defineStore } from 'pinia'
import { backend } from '../lib/backend'
import {
    canRevoke as iCanRevoke,
    invitableRoles as checkInvitableRoles,
} from '../lib/permissions'
import { useSessionStore } from './session'
import type { InviteResult, Member, Person, Role, RosterEntry } from '../lib/types'
import { computed, ref } from 'vue'

/** How many other people the toolbar stack shows before a `+N` chip. */
export const STACK_LIMIT = 4

/**
 * People on this project: the roster and who of it is online, for every role.
 * The role only decides who may invite and revoke. The server pushes both
 * lists (c11n/presence, c11n/members), so the dialog never polls.
 */
export const usePeopleStore = defineStore('people', () => {
    // state: () => ({
    const online = ref<Person[]>([]);
    const members = ref<Member[]>([]);
    const membersLoading = ref(false);
    const membersError = ref<string | null>(null);
    /** Id of the member whose revoke is armed (first click), if any. */
    const confirmingRevokeId = ref<string | null>(null);
    const revokingId = ref<string | null>(null);
    const inviteBusy = ref(false);
    const inviteError = ref<string | null>(null);
    const inviteResult = ref<InviteResult | null>(null);
    const dialogOpen = ref(false);
    const _unsubscribe = ref<(() => void) | null>(null);
    // }),

    //getters: {
    const invitableRoles = computed((): Role[] => {
        return checkInvitableRoles(useSessionStore().me?.role)
    });

    const canInvite = computed((): boolean => invitableRoles.value.length > 0);

    /**
     * One list for the dialog: every member in roster order, flagged online.
     * Someone online but not (yet) in the roster, before the first load lands
     * or past its 500-row cap, is appended so they are never missing.
     */
    const roster = computed((): RosterEntry[] => {
        const onlineIds = new Set(online.value.map((u) => u.id))
        const listed = new Set(members.value.map((m) => m.id))
        return [
            ...members.value.map((m) => ({ ...m, online: onlineIds.has(m.id) })),
            ...online.value
                .filter((u) => !listed.has(u.id))
                .map((u) => ({ ...u, email: '', disabled: false, online: true })),
        ]
    });

    /** Everyone online except me, in the server's (name) order. */
    const others = computed((state): Person[] => {
        const meId = useSessionStore().me?.id
        return online.value.filter((u) => u.id !== meId)
    });

    const stack = computed((): Person[] => {
        return others.value.slice(0, STACK_LIMIT)
    });

    const overflow = computed((): number => {
        return Math.max(0, others.value.length - STACK_LIMIT)
    });
    //},

    //actions: {
    /** Idempotent: one subscription while signed in. */
    function start() {
        if (_unsubscribe.value) return
        _unsubscribe.value = backend.subscribePeople(
            {
                onPresence: (snapshot) => {
                    online.value = snapshot.users
                },
                onMember: (member) => applyMember(member),
            },
        )
    }

    function stop() {
        _unsubscribe.value?.()
        _unsubscribe.value = null
        online.value = []
        members.value = []
        dialogOpen.value = false
    }

    function canRevoke(member: Member): boolean {
        return iCanRevoke(useSessionStore().me, member)
    }

    /** Upsert a pushed roster row, keeping the list's role,email order. */
    function applyMember(member: Member) {
        const i = members.value.findIndex((m) => m.id === member.id)
        if (i === -1) members.value.push(member)
        else members.value[i] = member
        members.value.sort((a, b) => a.role.localeCompare(b.role) || a.email.localeCompare(b.email))
        if (member.disabled && confirmingRevokeId.value === member.id) confirmingRevokeId.value = null
    }

    async function loadMembers() {
        membersLoading.value = true
        membersError.value = null
        try {
            // A copy: applyMember sorts in place, and the array is the caller's.
            members.value = [...(await backend.listMembers())]
        } catch (err) {
            membersError.value = (err as Error).message || 'Could not load members'
        } finally {
            membersLoading.value = false
        }
    }

    function openDialog() {
        dialogOpen.value = true
        inviteError.value = null
        inviteResult.value = null
        // The roster is pushed while the dialog is open, but a member the CLI
        // invited (out of process, no push) still shows up on the next open.
        void loadMembers()
    }

    function closeDialog() {
        dialogOpen.value = false
        confirmingRevokeId.value = null
    }

    /** `name` is optional: blank lets the server derive one from the email. */
    async function invite(email: string, role: Role, name = '') {
        inviteBusy.value = true
        inviteError.value = null
        inviteResult.value = null
        try {
            const trimmed = name.trim()
            inviteResult.value = trimmed
                ? await backend.invite(email.trim(), role, trimmed)
                : await backend.invite(email.trim(), role)
        } catch (err) {
            const status = (err as { status?: number } | null)?.status
            inviteError.value =
                status === 403
                    ? 'Your role cannot invite that user.'
                    : (err as Error).message || 'Invite failed, please try again'
        } finally {
            inviteBusy.value = false
        }
    }

    /** Two-step like delete: the first call arms, the second revokes. */
    async function revoke(member: Member) {
        if (revokingId.value) return
        if (confirmingRevokeId.value !== member.id) {
            confirmingRevokeId.value = member.id
            return
        }
        revokingId.value = member.id
        membersError.value = null
        try {
            await backend.revokeMember(member.id)
            confirmingRevokeId.value = null
            // The push usually lands first; this covers a dropped stream.
            applyMember({ ...member, disabled: true })
        } catch (err) {
            const status = (err as { status?: number } | null)?.status
            membersError.value =
                status === 403
                    ? 'Your role cannot revoke that member.'
                    : (err as Error).message || 'Could not revoke the member'
        } finally {
            revokingId.value = null
        }
    }

    function cancelRevoke() {
        confirmingRevokeId.value = null
    }

    return {
        start, stop, // App.vue
        dialogOpen, // App.vue
        openDialog, // Toolbar.vue
        others, // Toolbar.vue
        stack, // Toolbar.vue
        overflow, // Toolbar.vue
        invitableRoles, // PeopleDiaog.vue
        canInvite, // PeopleDialog.vue
        closeDialog, // PeopleDialog.vue
        invite, // PeopleDialog.vue
        inviteResult, // PeopleDialog.vue
        roster, // PeopleDialog.vue
        inviteBusy, // PeopleDialog.vue
        inviteError, // PeopleDialog.vue
        membersLoading, // PeopleDialog.vue
        membersError, // PeopleDialog.vue
        canRevoke, // PeopleDialog.vue
        confirmingRevokeId, // PeopleDialog.vue
        revokingId, // PeopleDialog.vue
        revoke, // PeopleDialog.vue
        cancelRevoke, // PeopleDialog.vue

        // tests only
        online,
        members,
        loadMembers,
    };
});
