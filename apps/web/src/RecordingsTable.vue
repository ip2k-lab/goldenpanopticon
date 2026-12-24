<script setup lang="ts">
import LocalTime from "./LocalTime.vue";
import { computed, ref } from 'vue';
import { toast } from 'vue-sonner';
import { addCartLine, cart, cartKey } from './cart-state';
import { prepareCartFeedback, showCartAddition } from './cart-feedback';
import CartToggle from './CartToggle.vue';
import SpeakerIdentity from './SpeakerIdentity.vue';
import LinePlayer from './LinePlayer.vue';
import { estimatedSpeechUtc, timeLabel, transcriptHref } from './transcript-state';
import { isPublicPlayerId } from './screenplay-player-events';

type Recording = {
  clip_id: string;
  speaker_name: string;
  steam_id: string | null;
  transcript: string;
  demo_id: string;
  map?: string | null;
  demo_time_ms?: number | string | null;
  recorded_at: string | null;
  recorded_at_basis?: string;
  round_time_ms?: number | string | null;
  duration_ms?: number | null;
  identity_state?: string;
  audio_url: string;
};
const props = withDefaults(defineProps<{
  clips: Recording[];
  snapshot: string;
  apiBase?: string;
  filterSpeaker?: boolean;
}>(), { apiBase: '' });
const emit = defineEmits<{ filterSpeaker: [speaker: { steamId: string; name: string }] }>();
const displayedClips = computed(() => props.clips.map(clip => ({
  ...clip,
  spokenUtc: estimatedSpeechUtc(clip.recorded_at, clip.recorded_at_basis, clip.demo_time_ms),
})));
const expandedClips = ref(new Set<string>());
const linePlayer = ref<InstanceType<typeof LinePlayer>>();
const currentClip = ref<Recording>();
let active: HTMLAudioElement | undefined;

function toggleDetails(id: string) {
  if (expandedClips.value.has(id)) expandedClips.value.delete(id);
  else expandedClips.value.add(id);
}
function lineHref(clip: Recording, view: 'screenplay' | 'table') {
  return '#transcript?' + new URLSearchParams({ demoId: clip.demo_id, clipId: clip.clip_id, view });
}
function audio(clip: Recording, download = false) {
  const suffix = download ? (clip.audio_url.includes('?') ? '&' : '?') + 'download=true' : '';
  return props.apiBase + clip.audio_url + suffix;
}
function playRow(event: MouseEvent, clip: Recording) {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
      (event.target instanceof Element && event.target.closest('a,button,input,summary,audio')) ||
      window.getSelection()?.isCollapsed === false) return;
  playClip(clip);
}
function playClip(clip: Recording) {
  currentClip.value = clip;
  linePlayer.value?.play(audio(clip), clip.speaker_name);
}
async function addPlayingLine(event: MouseEvent) {
  const clip = currentClip.value;
  if (!clip) return;
  const entry = { ...clip, snapshot: props.snapshot };
  const origin = (event.currentTarget as HTMLElement).getBoundingClientRect();
  if (!cart.value.some(item => cartKey(item) === cartKey(entry))) prepareCartFeedback();
  const result = await addCartLine(entry);
  if (result === 'added') { showCartAddition(origin); toast.success('Added dialogue to cart'); }
  else if (result === 'duplicate') toast('Already in cart');
}
function filterCurrentSpeaker() {
  const clip = currentClip.value;
  if (clip?.steam_id && isPublicPlayerId(clip.steam_id))
    emit('filterSpeaker', { steamId: clip.steam_id, name: clip.speaker_name });
}
function play(event: Event) {
  const next = event.target as HTMLAudioElement;
  if (active && active !== next) active.pause();
  active = next;
}
defineExpose({ clear: () => {
  linePlayer.value?.clear();
  currentClip.value = undefined;
  expandedClips.value.clear();
} });
</script>
<template>
  <div v-if="clips.length" class="recording-scroll">
  <table
    id="result-lines"
    tabindex="-1"
    class="line-table"
    aria-label="Search results by transmission"
  >
    <thead>
      <tr>
        <th scope="col" class="clock-col listing-clock" title="Estimated spoken local time, based on replay start and dialogue offset">Time<span class="sr-only"> (estimated spoken local time)</span></th>
        <th scope="col" class="speaker-col">Speaker</th>
        <th scope="col">Line</th>
        <th scope="col" class="audio-col">Audio</th>
      </tr>
    </thead>
    <tbody>
      <template v-for="clip in displayedClips" :key="clip.clip_id">
      <tr class="playable-recording" @click="playRow($event, clip)">
        <td class="clock-cell">
          <div class="line-time">
            <CartToggle :clip="{ ...clip, snapshot }" />
            <a
              :href="transcriptHref({ demoId: clip.demo_id })"
              :title="'Read demo transcript · ' + clip.map + ' · ' + timeLabel(clip.demo_time_ms) + ' from demo start'"
              ><LocalTime :value="clip.spokenUtc" /></a
            >
          </div>
        </td>
        <td class="speaker-cell">
          <SpeakerIdentity
            :speaker-id="clip.steam_id"
            :name="clip.speaker_name"
            :avatar-size="24"
            :api-base="apiBase"
          />
        </td>
        <td class="words-cell">
          <button class="recording-details" type="button" :aria-expanded="expandedClips.has(clip.clip_id)" aria-label="Recording details" @click="toggleDetails(clip.clip_id)">Details</button>
          <span class="recording-dialogue">{{ clip.transcript || '—' }}</span>
        </td>
        <td class="audio-cell">
          <button
            type="button"
            :aria-label="'Play or pause clip by ' + clip.speaker_name"
            @click="playClip(clip)"
          >
            {{
              linePlayer?.source === audio(clip) && linePlayer.playing
                ? 'Pause'
                : 'Play'
            }}
          </button>
          <a
            :href="audio(clip, true)"
            download
            :aria-label="'Download WAV by ' + clip.speaker_name"
            >WAV</a
          >
        </td>
      </tr>
      <tr v-if="expandedClips.has(clip.clip_id)" class="expanded-recording"><td colspan="4">
        <div class="recording-metadata">
          <span>Session time: <LocalTime :value="clip.recorded_at" /></span>
          <span>{{ clip.map }}</span><span>{{ clip.steam_id || 'Unresolved identity' }}</span>
          <span v-if="clip.identity_state">{{ clip.identity_state }}</span><span v-if="clip.duration_ms != null">{{ (clip.duration_ms / 1000).toFixed(1) }}s</span>
          <span v-if="clip.round_time_ms != null">Round {{ timeLabel(clip.round_time_ms) }}</span>
        </div>
        <div class="recording-links">
          <a :href="lineHref(clip, 'screenplay')">Show in Screenplay</a>
          <a v-if="clip.steam_id" :href="'#words/' + clip.steam_id">Speaker Words</a>
          <a :href="lineHref(clip, 'table')">Chronology</a>
        </div>
      </td></tr>
      </template>
    </tbody>
  </table>
  </div>
  <LinePlayer ref="linePlayer" @play="play">
    <template #before-label>
      <button v-if="filterSpeaker && currentClip" type="button" class="player-add-cart" aria-label="Add playing line to cart" title="Add playing line to cart" @click="addPlayingLine">
        <svg viewBox="0 0 30 24" width="26" height="22" aria-hidden="true" focusable="false">
          <path d="M1 8h11m-4-4 4 4-4 4M14 5h3l2 10h8l2-7H18m2 11a1.4 1.4 0 1 0 0 .1m6-.1a1.4 1.4 0 1 0 0 .1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </template>
    <template #label="{ label }">
      <button v-if="filterSpeaker && currentClip?.steam_id && isPublicPlayerId(currentClip.steam_id)" type="button" class="player-speaker-filter" :aria-label="'Filter lines by ' + label" @click="filterCurrentSpeaker">{{ label }}</button>
      <span v-else>{{ label }}</span>
    </template>
  </LinePlayer>
</template>

<style scoped>
.player-add-cart { display: inline-grid; place-items: center; padding: 3px !important; min-width: 34px; min-height: 32px; }
.player-speaker-filter { max-width: 30%; overflow-wrap: anywhere; text-decoration: underline; text-underline-offset: 2px; }
@media (max-width: 640px) { .player-speaker-filter { max-width: 100%; } }
</style>
