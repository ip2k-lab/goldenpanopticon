<script setup lang="ts">
import { computed } from 'vue';
import type { PlaybackState } from './screenplay-playback';
/** The screenplay player's controls; `embedded` draws them in the demo viewer's panel, which says itself which are unavailable. */
const props = defineProps<{ state: Pick<PlaybackState, 'status' | 'muted' | 'message' | 'line'>; disabled?: boolean;
  embedded?: boolean; unavailable?: readonly string[] }>();
const emit = defineEmits<{ first: []; rewind: []; toggle: []; stop: []; mute: [] }>();
const pausing = computed(() => ['playing', 'loading', 'waiting'].includes(props.state.status));
const toggleLabel = computed(() => pausing.value ? 'Pause playback' : 'Play');
const off = computed(() => new Set(props.unavailable ?? [...props.disabled ? ['first', 'rewind', 'toggle'] : [],
  ...props.state.line ? [] : ['rewind'], ...props.state.status === 'idle' ? ['stop'] : []]));
const rewindLabel = 'Rewind half a page';
const muteLabel = computed(() => props.state.muted ? 'Unmute audio' : 'Mute audio');
</script>
<template>
  <div class="playback-dock" :class="{ embedded }">
    <div class="playback-transport" role="group" :aria-label="embedded ? 'Demo playback' : 'Screenplay playback'">
      <button type="button" :disabled="off.has('first')" aria-label="Play from first voice in this scope" title="Play from first voice in this scope" @click="emit('first')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14M19 5 8 12l11 7Z" /></svg>
      </button>
      <button type="button" :disabled="off.has('rewind')" :aria-label="rewindLabel" :title="rewindLabel" @click="emit('rewind')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3 3 8l5 4M3 8h10a8 8 0 1 1-7 12" /></svg>
      </button>
      <button type="button" :disabled="off.has('toggle')" :aria-label="toggleLabel" :title="toggleLabel" @click="emit('toggle')">
        <svg v-if="pausing" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14" /></svg>
        <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="m7 4 14 8-14 8Z" /></svg>
      </button>
      <button type="button" :disabled="off.has('stop')" aria-label="Stop playback" title="Stop playback" @click="emit('stop')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14v14H5Z" /></svg>
      </button>
      <button type="button" :aria-label="muteLabel" :title="muteLabel" @click="emit('mute')">
        <!-- Icons describe the action: cross the speaker to mute audible audio. -->
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m11 4-6 5H2v6h3l6 5Z" /><path v-if="!state.muted" d="m16 8 6 8m0-8-6 8" /><path v-else d="M16 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" /></svg>
      </button>
    </div>
    <p v-if="state.message" class="playback-message" role="status">{{ state.message }}</p>
    <span v-else-if="!embedded" class="sr-only" role="status">{{ state.line ? state.status + ': ' + state.line.speaker_name : '' }}</span>
  </div>
</template>
<style scoped>
.playback-dock { position: fixed; z-index: 90; bottom: max(.75rem, env(safe-area-inset-bottom)); left: 50%; transform: translateX(-50%); max-width: calc(100vw - 1rem); }
.playback-transport { display: flex; align-items: center; gap: .1rem; width: max-content; margin: auto; padding: .25rem; border: 1px solid var(--line, #a99b80); border-radius: 999px; background: var(--surface-raised, #f4ead5); color: var(--ink, #24211b); box-shadow: 0 3px 16px #0004; }
.playback-transport button { display: grid; place-items: center; width: 40px; height: 40px; min-width: 40px; min-height: 40px; padding: .5rem; border: 0; border-radius: 50%; box-shadow: none; background: transparent; color: inherit; }
.playback-transport button:hover:not(:disabled) { background: var(--accent); color: var(--accent-ink); }
.playback-transport button:focus-visible { outline: 2px solid var(--cool, #236f85); outline-offset: 2px; }
.playback-dock.embedded { position: static; transform: none; max-width: none; }
.embedded .playback-transport { margin: 0; gap: 0; padding: 0 .15rem; box-shadow: none; }
.embedded .playback-transport button { width: 44px; height: 44px; min-width: 44px; min-height: 44px; }
svg { width: 21px; height: 21px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
svg text { fill: currentColor; stroke: none; font-size: 10px; }
.playback-message { max-width: 24rem; margin: .3rem 0 0; padding: .35rem .6rem; border-radius: .3rem; background: var(--surface-raised, #f4ead5); color: var(--ink, #24211b); font-size: .85rem; box-shadow: 0 2px 8px #0003; }
@media print { .playback-dock { display: none; } }
</style>
