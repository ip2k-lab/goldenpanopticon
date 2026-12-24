<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import PlayerNameLink from './PlayerNameLink.vue';
import { useNameClicks } from './player-name-clicks';
import type { TranscriptLine } from './transcript-state';
const props = withDefaults(
  defineProps<{
    speakerId?: string | null;
    name?: string;
    apiBase?: string;
    profileLink?: boolean;
    avatarSize?: number;
    avatarOnly?: boolean;
    /** The voice line this name belongs to, on the transcript page. */
    line?: TranscriptLine;
  }>(),
  { apiBase: '', profileLink: true, avatarSize: 36 },
);
const failed = ref(false);
const onTranscript = !!useNameClicks();
const id = computed(() => {
  const value = props.speakerId;
  if (!value || !/^\d{17}$/.test(value)) return null;
  const account = BigInt(value) - 76561197960265728n;
  return account > 0n && account <= 4294967295n ? value : null;
});
const label = computed(
  () => props.name?.trim() || (id.value ? 'Unknown speaker' : 'Anonymous speaker'),
);
const initials = computed(() => Array.from(label.value).slice(0, 2).join('').toLocaleUpperCase());
const size = computed(() => Math.max(24, Math.min(96, props.avatarSize)));
// A deployment may disable avatar reads simply by omitting its local cache mount.
const avatar = computed(() =>
  id.value ? `${props.apiBase}/api/speakers/${id.value}/avatar` : null,
);
watch([id, avatar], () => {
  failed.value = false;
});
</script>
<template>
  <component :is="avatarOnly && id && profileLink ? 'a' : 'span'" class="speaker-identity" :href="avatarOnly && id && profileLink ? `#speaker/${id}` : undefined" :aria-label="avatarOnly ? label : undefined" :title="avatarOnly ? label : undefined">
    <span
      class="speaker-avatar"
      :style="{ width: `${size}px`, height: `${size}px` }"
      aria-hidden="true"
    >
      <img
        v-if="avatar && !failed"
        :src="avatar"
        alt=""
        :width="size"
        :height="size"
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        @error="failed = true"
      />
      <span v-else>{{ initials }}</span>
    </span>
    <PlayerNameLink v-if="onTranscript && !avatarOnly && profileLink && (id || line)" :name="label" :href="id ? `#speaker/${id}` : undefined" :line="line" class="speaker-name">{{ label }}</PlayerNameLink>
    <a v-else-if="!avatarOnly && id && profileLink" :href="`#speaker/${id}`" class="speaker-name">{{ label }}</a>
    <span v-else-if="!avatarOnly" class="speaker-name">{{ label }}</span>
  </component>
</template>
<style scoped>
.speaker-identity {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
}
.speaker-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-strong);
  border: 1px solid var(--cool);
  color: var(--accent-ink);
  border-radius: 3px;
  flex-shrink: 0;
  font-size: 0.72rem;
  font-weight: 700;
  overflow: hidden;
}
.speaker-avatar img {
  display: block;
  object-fit: cover;
  border-radius: inherit;
}
.speaker-name {
  overflow-wrap: anywhere;
  min-width: 0;
  line-height: 1.45;
}
.speaker-name:focus-visible {
  outline: 3px solid var(--focus);
  outline-offset: 4px;
}
</style>
