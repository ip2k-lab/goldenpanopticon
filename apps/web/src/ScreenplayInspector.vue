<script setup lang="ts">
import { archiveDayInterval } from './local-time';
import LocalTime from "./LocalTime.vue";
import PlayerNameLink from './PlayerNameLink.vue';
import { computed, nextTick, ref, watch } from 'vue';
import type { SceneContext, ScreenplayEntry } from './screenplay-state';
import { entryDemo } from './screenplay-state';
import type { TranscriptLine, TranscriptWord } from './transcript-state';
import { estimatedSpeechUtc, exactSeconds, timeLabel, transcriptHref } from './transcript-state';
import { isPublicPlayerId } from './screenplay-player-events';
const props = defineProps<{ entry: ScreenplayEntry; sourceEntries?: ScreenplayEntry[]; scene?: SceneContext; word?: TranscriptWord; apiBase: string; inCart?: boolean }>();
const emit = defineEmits<{
  close: []; play: [line: TranscriptLine]; playWord: [line: TranscriptLine, word: TranscriptWord, event: MouseEvent];
  addLine: [line: TranscriptLine, event: MouseEvent];
}>();
const closeButton = ref<HTMLButtonElement>();
const item = computed(() => props.entry.type === 'voice' ? props.entry.line : props.entry.type === 'chat' ? props.entry.chat : props.entry.event);
const person = computed(() => props.entry.type === 'voice' ? { id: props.entry.line.steam_id, name: props.entry.line.speaker_name } : props.entry.type === 'chat' ? { id: props.entry.chat.steam_id, name: props.entry.chat.handle } : { id: props.entry.event.actor_steam_id, name: props.entry.event.actor_handle });
const roundNumber = computed(() => item.value.round_number);
const recordedBasis = computed(() => props.entry.type === 'voice' ? props.entry.line.recorded_at_basis : props.entry.type === 'event' ? props.entry.event.recorded_at_basis : null);
const spokenUtc = computed(() => props.entry.type === 'voice'
  ? estimatedSpeechUtc(props.entry.line.recorded_at, props.entry.line.recorded_at_basis, props.entry.line.demo_time_ms) : null);
const recordedDay = computed(() => {
  const date = item.value.recorded_at ? new Date(item.value.recorded_at) : null;
  return date && Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 10) : null;
});
const recordedDescription = computed(() => ['demo_listing', 'source.session_at_listing'].includes(recordedBasis.value ?? '') ? 'Demo listing; not the exact speech time' : recordedBasis.value ? `Source: ${recordedBasis.value}` : 'Source time');
const roundBasis = computed(() => props.entry.type !== 'chat' && props.entry.type !== 'voice' ? props.entry.event.round_time_basis : props.entry.type === 'voice' ? props.entry.line.round_time_basis : null);
watch(() => props.entry, () => void nextTick(() => closeButton.value?.focus()), { immediate: true });
</script>
<template>
  <aside class="screenplay-inspector" aria-label="Line details" @keydown.esc.stop="emit('close')">
    <div class="inspector-heading"><h3>Details</h3><button ref="closeButton" type="button" aria-label="Close details" @click="emit('close')">×</button></div>
    <dl>
      <template v-if="person.name"><dt>Player</dt><dd><PlayerNameLink v-if="isPublicPlayerId(person.id)" details :name="person.name" :href="'#speaker/' + person.id">{{ person.name }}</PlayerNameLink><span v-else>{{ person.name }}</span></dd></template>
      <dt>Demo</dt><dd><a :href="transcriptHref({ demoId: entryDemo(entry) })">{{ entryDemo(entry) }}</a></dd>
      <template v-if="item.map"><dt>Map</dt><dd>{{ item.map }}</dd></template>
      <template v-if="scene?.provenance"><dt>Scene location</dt><dd>{{ scene.label }}<small>{{ scene.provenance }}</small></dd></template>
      <template v-if="sourceEntries && sourceEntries.length > 1"><dt>Source events</dt><dd><span v-for="source in sourceEntries" :key="source.type === 'event' ? source.event.event_id : ''"><template v-if="source.type === 'event'">{{ source.event.event_id }}<small>Source event {{ source.event.source_ordinal }}</small></template></span></dd></template>
      <dt>Demo time</dt><dd>{{ timeLabel(item.demo_time_ms) }} <small>from demo start</small></dd>
      <template v-if="item.round_time_ms != null"><dt>Round time</dt><dd>{{ timeLabel(item.round_time_ms) }}<small v-if="roundBasis">{{ roundBasis === 'round_intervals.round_start' ? 'From round start' : roundBasis }}</small></dd></template>
      <template v-if="roundNumber != null"><dt>Round</dt><dd>{{ roundNumber }}</dd></template>
      <template v-if="spokenUtc"><dt>Spoken time (est.)</dt><dd><LocalTime :value="spokenUtc" /></dd></template>
      <dt>Session date</dt><dd><a v-if="recordedDay" :href="transcriptHref({ day: recordedDay })" :title="'Open archive interval: ' + archiveDayInterval(recordedDay)" :aria-label="'Open archive interval: ' + archiveDayInterval(recordedDay)"><LocalTime :value="item.recorded_at" /></a><span v-else><LocalTime :value="item.recorded_at" /></span><small>{{ recordedDescription }}</small></dd>
    </dl>
    <div v-if="entry.type === 'voice'" class="inspector-actions">
      <button type="button" :aria-pressed="!!inCart" @click="emit('addLine', entry.line, $event)">{{ inCart ? "Remove line from cart" : "Add line to cart" }}</button>
      <button type="button" @click="emit('play', entry.line)">Play clip</button>
      <button v-if="word && exactSeconds(word) !== null" type="button" @click="emit('playWord', entry.line, word, $event)">Play from “{{ word.text }}”</button>
      <a :href="apiBase + entry.line.audio_url + (entry.line.audio_url.includes('?') ? '&' : '?') + 'download=true'" download>Download WAV</a>
    </div>
  </aside>
</template>
<style scoped>
.screenplay-inspector { position: fixed; z-index: 100; top: 0; right: 0; height: 100dvh; overflow: auto; box-sizing: border-box; width: min(24rem, 100vw); padding: 1.5rem; background: var(--paper, #f4ead5); color: #24211b; box-shadow: -8px 0 30px #0004; font-family: var(--font-body, sans-serif); }
.inspector-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.inspector-heading h3 { margin: 0; }
.inspector-heading button { font-size: 1.5rem; min-width: 2.75rem; min-height: 2.75rem; }
dl { display: grid; grid-template-columns: minmax(5rem, auto) 1fr; gap: .75rem 1rem; }
dt { font-weight: 700; } dd { margin: 0; overflow-wrap: anywhere; } dd small { display: block; }
.inspector-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; }
.inspector-actions button, .inspector-actions a { min-height: 2.75rem; }
@media print { .screenplay-inspector { display: none; } }
</style>
