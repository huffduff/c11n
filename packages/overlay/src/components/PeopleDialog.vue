<script setup lang="ts">
// People: who is online (every role), and for owner/team the invite form and
// the roster with revoke. A native modal <dialog> inside the shadow root: the
// top layer puts it above anything on the reviewed page, and the browser
// supplies the focus trap, Esc and the inert background. The server enforces
// every rule shown here (ADR 0008); hiding a control is courtesy only.
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Avatar from './Avatar.vue'
import { usePeopleStore } from '../stores/people'
import { useSessionStore } from '../stores/session'
import type { Role } from '../lib/types'
import { storeToRefs } from 'pinia'

const people = usePeopleStore()
const {
    invitableRoles,
    inviteBusy,
    inviteResult,
    inviteError,
    revokingId,
    confirmingRevokeId,
    canManage,
    online,
    members,
    membersLoading,
    membersError,
} = storeToRefs(people);

const session = useSessionStore()
const { me } = storeToRefs(session)

const dialog = ref<HTMLDialogElement | null>(null)

const inviteEmail = ref('')
const inviteName = ref('')
const inviteRole = ref<Role>(invitableRoles.value[0] ?? 'client')
const inviteCopied = ref(false)
const linkInput = ref<HTMLInputElement | null>(null)

// A role that is no longer offered must not stay selected.
watch(invitableRoles,
  (roles) => {
    if (!roles.includes(inviteRole.value)) inviteRole.value = roles[0] ?? 'client'
  },
)

onMounted(() => {
  const el = dialog.value
  if (!el) return
  // jsdom (and very old engines) have no showModal: an open, non-modal dialog
  // still renders the same content.
  if (typeof el.showModal === 'function') el.showModal()
  else el.setAttribute('open', '')
})

onBeforeUnmount(() => {
  if (dialog.value?.open && typeof dialog.value.close === 'function') dialog.value.close()
})

// Esc fires `cancel`; let the store close it so state and DOM stay in step.
function onCancel(event: Event) {
  event.preventDefault()
  people.closeDialog()
}

// A click on the backdrop lands on the <dialog> element itself.
function onClick(event: MouseEvent) {
  if (event.target === dialog.value) people.closeDialog()
}

async function submitInvite() {
  inviteCopied.value = false
  await people.invite(inviteEmail.value, inviteRole.value, inviteName.value)
  if (inviteResult.value) {
    await nextTick()
    linkInput.value?.select()
  }
}

/**
 * Copy with a fallback: the clipboard API needs a secure context and a user
 * gesture, and it is unavailable in some embedded browsers. Selecting the text
 * leaves the user able to copy it by hand.
 */
async function copyInvite() {
  const link = inviteResult.value?.link ?? ''
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(link)
      inviteCopied.value = true
      return
    }
  } catch {
    // Clipboard blocked or unavailable: fall through to selecting the text.
  }
  linkInput.value?.focus()
  linkInput.value?.select()
  inviteCopied.value = true
}
</script>

<template>
  <dialog
    ref="dialog"
    class="c11n-people"
    aria-labelledby="c11n-people-title"
    @cancel="onCancel"
    @click="onClick"
  >
    <div class="c11n-people-body">
      <header class="c11n-people-header">
        <h2 id="c11n-people-title" class="c11n-people-title">People</h2>
        <button
          class="c11n-people-close"
          type="button"
          aria-label="Close people"
          @click="people.closeDialog()"
        >
          ×
        </button>
      </header>

      <section class="c11n-online" aria-label="Online now">
        <h3 class="c11n-people-section">Online now</h3>
        <ul class="c11n-online-list">
          <li v-for="u in online" :key="u.id" class="c11n-online-user" :data-user-id="u.id">
            <Avatar :id="u.id" :name="u.name" :role="u.role" />
            <span class="c11n-online-name">{{ u.name }}</span>
            <span v-if="u.id === me?.id" class="c11n-online-you">you</span>
            <span class="c11n-online-role">{{ u.role }}</span>
          </li>
        </ul>
      </section>

      <section v-if="canManage" class="c11n-invite" aria-label="Invite a reviewer">
        <h3 class="c11n-people-section">Invite</h3>
        <form class="c11n-invite-form" @submit.prevent="submitInvite">
          <input
            v-model="inviteEmail"
            class="c11n-input c11n-invite-email"
            type="email"
            placeholder="Email"
            aria-label="Invitee email"
            autocomplete="off"
            required
            :disabled="inviteBusy"
          />
          <input
            v-model="inviteName"
            class="c11n-input c11n-invite-name"
            type="text"
            placeholder="Name (optional)"
            aria-label="Invitee name (optional; they can change it)"
            autocomplete="off"
            maxlength="80"
            :disabled="inviteBusy"
          />
          <select
            v-model="inviteRole"
            class="c11n-input c11n-invite-role"
            aria-label="Role"
            :disabled="inviteBusy"
          >
            <option v-for="r in invitableRoles" :key="r" :value="r">{{ r }}</option>
          </select>
          <button
            class="c11n-btn c11n-invite-submit"
            type="submit"
            :disabled="inviteBusy || !inviteEmail"
          >
            {{ inviteBusy ? 'Creating…' : 'Create link' }}
          </button>
        </form>
        <p v-if="inviteError" class="c11n-invite-error" role="alert">{{ inviteError }}</p>
        <div v-if="inviteResult" class="c11n-invite-result">
          <input
            ref="linkInput"
            class="c11n-input c11n-invite-link"
            :value="inviteResult.link"
            readonly
            aria-label="Invite link"
            @focus="($event.target as HTMLInputElement).select()"
          />
          <button class="c11n-btn c11n-invite-copy" type="button" @click="copyInvite">
            {{ inviteCopied ? 'Copied' : 'Copy' }}
          </button>
        </div>
      </section>

      <section v-if="canManage" class="c11n-members" aria-label="Members">
        <h3 class="c11n-people-section">Members</h3>
        <p v-if="membersLoading && !members.length" class="c11n-members-loading">
          Loading members…
        </p>
        <p v-if="membersError" class="c11n-members-error" role="alert">{{ membersError }}</p>
        <ul v-if="members.length" class="c11n-members-list">
          <li
            v-for="m in members"
            :key="m.id"
            class="c11n-member"
            :class="{ 'c11n-member-disabled': m.disabled }"
            :data-member-email="m.email"
          >
            <Avatar :id="m.id" :name="m.name" :email="m.email" :role="m.role" />
            <span class="c11n-member-who">
              <span class="c11n-member-name">{{ m.name }}</span>
              <span class="c11n-member-email" :title="m.email">{{ m.email }}</span>
            </span>
            <span class="c11n-member-role">{{ m.role }}</span>
            <span v-if="m.disabled" class="c11n-member-disabled-tag">revoked</span>
            <template v-if="people.canRevoke(m)">
              <template v-if="confirmingRevokeId === m.id">
                <button
                  class="c11n-btn c11n-member-revoke-confirm"
                  type="button"
                  :disabled="revokingId === m.id"
                  @click="people.revoke(m)"
                >
                  {{ revokingId === m.id ? 'Revoking…' : 'Confirm' }}
                </button>
                <button
                  class="c11n-btn c11n-btn-ghost c11n-member-revoke-cancel"
                  type="button"
                  :disabled="revokingId === m.id"
                  @click="people.cancelRevoke()"
                >
                  Cancel
                </button>
              </template>
              <button
                v-else
                class="c11n-btn c11n-btn-ghost c11n-member-revoke"
                type="button"
                :disabled="!!revokingId"
                @click="people.revoke(m)"
              >
                Revoke
              </button>
            </template>
          </li>
        </ul>
      </section>
    </div>
  </dialog>
</template>
