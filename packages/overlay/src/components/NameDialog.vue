<script setup lang="ts">
// "What should reviewers call you?" Opens on first sign-in, prefilled with the
// name the inviter gave or the one derived from the email, until the person
// saves it (keeping it unchanged counts); and from the self menu's Edit name.
// A native modal <dialog> like PeopleDialog: top layer, focus trap, Esc.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Avatar from './Avatar.vue'
import { useSessionStore } from '../stores/session'

/** Same ceiling as the server (internal/hooks/names.go). */
const MAX_NAME = 80

const session = useSessionStore()
const dialog = ref<HTMLDialogElement | null>(null)
const input = ref<HTMLInputElement | null>(null)
const name = ref(session.me?.name ?? '')

/** First sign-in: there is no "not now", only a name to keep or change. */
const firstRun = computed(() => !session.me?.nameConfirmed)
const trimmed = computed(() => name.value.trim().replace(/\s+/g, ' '))

onMounted(() => {
  const el = dialog.value
  if (!el) return
  if (typeof el.showModal === 'function') el.showModal()
  else el.setAttribute('open', '')
  input.value?.select()
})

onBeforeUnmount(() => {
  if (dialog.value?.open && typeof dialog.value.close === 'function') dialog.value.close()
})

function onCancel(event: Event) {
  event.preventDefault()
  if (!firstRun.value) session.cancelNameEdit()
}

function submit() {
  if (!trimmed.value || session.savingName) return
  void session.saveName(trimmed.value)
}
</script>

<template>
  <dialog ref="dialog" class="c11n-name-dialog" aria-labelledby="c11n-name-title" @cancel="onCancel">
    <form class="c11n-name-body" @submit.prevent="submit">
      <h2 id="c11n-name-title" class="c11n-people-title">
        {{ firstRun ? 'What should reviewers call you?' : 'Your name' }}
      </h2>
      <p v-if="firstRun" class="c11n-name-hint">
        Everyone on this review sees it next to your comments.
      </p>
      <div class="c11n-name-row">
        <Avatar v-if="session.me" :id="session.me.id" :name="trimmed || session.me.name" />
        <input
          ref="input"
          v-model="name"
          class="c11n-input c11n-name-input"
          type="text"
          aria-label="Your name"
          autocomplete="name"
          :maxlength="MAX_NAME"
          required
          :disabled="session.savingName"
        />
      </div>
      <p v-if="session.nameError" class="c11n-invite-error" role="alert">{{ session.nameError }}</p>
      <div class="c11n-name-actions">
        <button
          v-if="!firstRun"
          class="c11n-btn c11n-btn-ghost c11n-name-cancel"
          type="button"
          :disabled="session.savingName"
          @click="session.cancelNameEdit()"
        >
          Cancel
        </button>
        <button class="c11n-btn c11n-name-save" type="submit" :disabled="!trimmed || session.savingName">
          {{ session.savingName ? 'Saving…' : firstRun ? 'Continue' : 'Save' }}
        </button>
      </div>
    </form>
  </dialog>
</template>
