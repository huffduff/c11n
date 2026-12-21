<script setup lang="ts">
// One initials avatar. Purely presentational: the parent decides whether it is
// a button, and supplies the accessible name for interactive use.
import { computed } from 'vue'
import { avatarColor, initials } from '../lib/avatar'
import type { Role } from '../lib/types'

const props = defineProps<{
  id: string
  name: string
  email?: string
  role?: Role
  /** Show the online badge. */
  online?: boolean
}>()

const label = computed(() => {
  const who = props.name || props.email || 'Unknown'
  return props.online ? `${who} (online)` : who
})
</script>

<template>
  <span
    class="c11n-avatar"
    :style="{ background: avatarColor(id) }"
    :title="label"
    role="img"
    :aria-label="label"
    :data-user-id="id"
  >
    {{ initials(name, email) }}
    <span v-if="role === 'agent'" class="c11n-avatar-bot" aria-hidden="true">⚙</span>
    <span v-if="online" class="c11n-avatar-online" aria-hidden="true"></span>
  </span>
</template>
