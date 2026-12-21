<script setup lang="ts">
// People: every member, with a badge on whoever is online, for every role;
// the role only adds the invite form and revoke. A native modal <dialog>
// inside the shadow root: the top layer puts it above anything on the
// reviewed page, and the browser
// supplies the focus trap, Esc and the inert background. The server enforces
// every rule shown here (ADR 0008); hiding a control is courtesy only.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { X, Send, ClipboardCopy, ClipboardCheck, EllipsisVertical } from '@lucide/vue'
import Avatar from './Avatar.vue'
import { useMenuPopover } from '../lib/menu'
import { usePeopleStore } from '../stores/people'
import { useSessionStore } from '../stores/session'
import type { Role, RosterEntry } from '../lib/types'
import { storeToRefs } from 'pinia'

const people = usePeopleStore()
const {
    invitableRoles,
    inviteBusy,
    inviteResult,
    inviteError,
    revokingId,
    confirmingRevokeId,
    canInvite,
    roster,
    membersLoading,
    membersError,
} = storeToRefs(people);

const session = useSessionStore()
const { me } = storeToRefs(session)

const dialog = useTemplateRef('dialog')

const inviteEmail = ref('')
const inviteName = ref('')
const inviteRole = ref<Role>(invitableRoles.value[0] ?? 'client')
const inviteCopied = ref(false)
const linkInput = useTemplateRef('linkInput')

/**
 * Me first, then whoever is online, then the other active members, then the
 * revoked ones. Within a group the roster's own (role, email) order stands:
 * Array.prototype.sort is stable.
 */
const sorted = computed(() => {
  const meId = me.value?.id
    const rank = (m: RosterEntry) => {
      switch (true) {
          case m.id === meId:
              return 0;
          case m.role === 'owner':
              return 1;
          case m.online:
              return 2;
          case !m.disabled:
              return 3;
          default:
              return 4;
      }
  }

  return [...roster.value].sort((a, b) => rank(a) - rank(b))
})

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
  el.showModal()
})

onBeforeUnmount(() => {
  const el = dialog.value
  if (el && el.open) el.close()
})

/**
 * Per-member action menu (lib/menu.ts): in the top layer it sits above this
 * modal dialog and is not clipped by the scrolling list. Add new actions to
 * the menu and to `hasActions`; a one-click item closes the menu itself with
 * `popovertargetaction="hide"`. Revoke instead swaps the items for its
 * Confirm/Cancel step in place.
 */
function hasActions(m: RosterEntry): boolean {
  return people.canRevoke(m)
}

function menuId(m: RosterEntry): string {
  return `c11n-member-menu-${m.id}`
}

const memberMenu = useMenuPopover()

function onMenuToggle(event: Event, m: RosterEntry) {
  memberMenu.onToggle(event)
  // However the menu closed (Cancel, Esc, light dismiss, another row's menu),
  // an armed revoke must not outlive the only place that shows it.
  if ((event as ToggleEvent).newState === 'open') return
  if (confirmingRevokeId.value === m.id && revokingId.value !== m.id) people.cancelRevoke()
}

/** Arms the two-step revoke; the menu then shows Confirm/Cancel in place. */
async function startRevoke(m: RosterEntry) {
  await people.revoke(m)
  await nextTick()
  dialog.value?.querySelector<HTMLElement>(`#${menuId(m)} .c11n-member-revoke-confirm`)?.focus()
}

// Esc fires `cancel`; let the store close it so state and DOM stay in step.
function onCancel(event: Event) {
  event.preventDefault()
  people.closeDialog()
}

// A click on the backdrop lands on the <dialog> element itself.
function onClick(event: MouseEvent) {
  if (event.target === dialog.value) people.closeDialog()
}

function closeDialog() {
    people.closeDialog()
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
          @click="closeDialog()"
        >
          <X></X>
        </button>
      </header>

      <section v-if="canInvite" class="c11n-invite" aria-label="Invite a reviewer">
        <form class="c11n-invite-form" @submit.prevent="submitInvite">
        <div class="c11n-inset-field">
            <label for="c11n-invite-email">Invite others</label>
            <input id="c11n-invite-email"
            v-model="inviteEmail"
            class="c11n-input c11n-invite-email"
            type="email"
            placeholder="Email"
            aria-label="Invitee email"
            autocomplete="off"
            required
            :disabled="inviteBusy"
          />
        </div>

          <!--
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
          -->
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
              <Send></Send>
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
              <ClipboardCheck v-if="inviteCopied"></ClipboardCheck>
              <ClipboardCopy v-else></ClipboardCopy>
          </button>
        </div>
      </section>
      <section class="c11n-members" aria-label="Members">
        <!-- <h3 class="c11n-people-section">Members</h3> -->
        <p v-if="membersLoading && !roster.length" class="c11n-members-loading">
          Loading members…
        </p>
        <p v-if="membersError" class="c11n-members-error" role="alert">{{ membersError }}</p>
        <ul v-if="roster.length" class="c11n-members-list">
          <li
            v-for="m in sorted"
            :key="m.id"
            :class="['c11n-member', { 'c11n-member-disabled': m.disabled }]"
            :data-user-id="m.id"
            :data-member-email="m.email"
            :data-online="m.online"
          >
            <Avatar :id="m.id" :name="m.name" :email="m.email" :role="m.role" :online="m.online" />
            <span class="c11n-member-who">
              <span class="c11n-member-name">
                {{ m.name }}
                <span v-if="m.id === me?.id" class="c11n-member-you">(you)</span>
              </span>
              <span v-if="m.email" class="c11n-member-email" :title="m.email">{{ m.email }}</span>
            </span>
            <span v-if="m.disabled" class="c11n-member-disabled-tag">revoked</span>
            <span v-else class="c11n-member-role">{{ m.role }}</span>
            <!-- <template> -->
              <button
                class="c11n-member-menu-toggle"
                type="button"
                :disabled="!hasActions(m)"
                :popovertarget="menuId(m)"
                :aria-controls="menuId(m)"
                aria-haspopup="menu"
                :aria-label="`Actions for ${m.name}`"
              >
                <EllipsisVertical :size="16" />
              </button>
              <div
                :id="menuId(m)"
                class="c11n-menu c11n-member-menu"
                popover="auto"
                role="menu"
                :aria-label="`Actions for ${m.name}`"
                @toggle="onMenuToggle($event, m)"
                @keydown="memberMenu.onKeydown"
              >
                <template v-if="confirmingRevokeId === m.id">
                  <p class="c11n-menu-prompt">Revoke access for {{ m.name }}?</p>
                  <div class="c11n-menu-actions">
                    <button
                      class="c11n-btn c11n-btn-ghost c11n-member-revoke-cancel"
                      type="button"
                      role="menuitem"
                      :popovertarget="menuId(m)"
                      popovertargetaction="hide"
                      :disabled="revokingId === m.id"
                      @click="people.cancelRevoke()"
                    >
                      Cancel
                    </button>
                    <button
                      class="c11n-btn c11n-btn-danger c11n-member-revoke-confirm"
                      type="button"
                      role="menuitem"
                      :disabled="revokingId === m.id"
                      @click="people.revoke(m)"
                    >
                      {{ revokingId === m.id ? 'Revoking…' : 'Revoke' }}
                    </button>
                  </div>
                </template>
                <template v-else>
                  <button
                    v-if="people.canRevoke(m)"
                    class="c11n-menu-item c11n-menu-item-danger c11n-member-revoke"
                    type="button"
                    role="menuitem"
                    :disabled="!!revokingId"
                    @click="startRevoke(m)"
                  >
                    Revoke
                  </button>
                </template>
              </div>
            <!-- </template> -->
          </li>
        </ul>
      </section>
    </div>
  </dialog>
</template>
