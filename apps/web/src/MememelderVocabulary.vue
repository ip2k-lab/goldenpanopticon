<script setup lang="ts">
import { siteMuted, syncNativeMute } from './site-audio';
import PlayIcon from './PlayIcon.vue';
import { utcInstant, localTimestamp, localTimestampTitle } from './local-time';
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { checkedResponse, RemixRevision } from './remix-state';
import { occurrencePage, exactResponse, type WordChoice, type Occurrence } from './mememelder-vocabulary-state';
const props = defineProps<{ snapshot: string; steamid: string }>();
const emit = defineEmits<{ append: [token: string, occurrenceId: string] }>();
const filter = ref(''),
  words = ref<WordChoice[]>([]),
  expanded = ref(''),
  rows = ref<Occurrence[]>([]),
  cursor = ref<string | null>(null),
  pageBusy = ref(false),
  pageError = ref('');
const busy = ref(false),
  error = ref(''),
  playing = ref(''),
  previewUrl = ref('');
const audio = ref<HTMLAudioElement>();
// This player lives in a word loop: a static template ref would become an array.
function setAudio(element: unknown) {
  audio.value = element instanceof HTMLAudioElement ? element : undefined;
}
const requests = new RemixRevision(),
  auditions = new RemixRevision(),
  pages = new RemixRevision();
let timer: ReturnType<typeof setTimeout>;
function discardAudio() {
  audio.value?.pause();
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
  previewUrl.value = '';
  playing.value = '';
}
watch(
  [() => props.snapshot, () => props.steamid],
  () => {
    filter.value = '';
    closeWord();
    auditions.invalidate();
    discardAudio();
  },
  { flush: 'sync' },
);
watch(
  [filter, () => props.snapshot, () => props.steamid],
  () => {
    requests.invalidate();
    closeWord();
    clearTimeout(timer);
    words.value = [];
    error.value = '';
    busy.value = true;
    timer = setTimeout(async () => {
      const { revision, signal } = requests.request();
      const query = new URLSearchParams({
        snapshot: props.snapshot,
        steamid: props.steamid,
        prefix: filter.value,
        limit: '36',
      });
      try {
        const data = await (
          await checkedResponse(await fetch('/api/mememelder/vocabulary?' + query, { signal }))
        ).json();
        if (requests.current(revision)) {
          if (
            data.snapshot !== props.snapshot ||
            data.steamid !== props.steamid ||
            data.prefix !== filter.value
          )
            throw new Error('Words changed; try the filter again.');
          words.value = data.words;
        }
      } catch (e) {
        if (requests.current(revision) && !signal.aborted) error.value = (e as Error).message;
      } finally {
        if (requests.current(revision)) busy.value = false;
      }
    }, 200);
  },
  { immediate: true, flush: 'sync' },
);
function closeWord() {
  pages.invalidate();
  auditions.invalidate();
  discardAudio();
  expanded.value = '';
  rows.value = [];
  cursor.value = null;
  pageBusy.value = false;
  pageError.value = '';
}
function toggleWord(token: string) {
  const same = expanded.value === token;
  closeWord();
  if (same) return;
  expanded.value = token;
  void loadPage();
}
async function loadPage() {
  if (!expanded.value || pageBusy.value) return;
  pages.invalidate();
  const { revision, signal } = pages.request();
  const word = expanded.value, snapshot = props.snapshot;
  const query = new URLSearchParams({ snapshot, steamid: props.steamid, word, limit: '20' });
  if (cursor.value) query.set('cursor', cursor.value);
  pageBusy.value = true;
  pageError.value = '';
  try {
    const data = await (await exactResponse(await fetch('/api/mememelder/occurrences?' + query, { signal }))).json();
    if (!pages.current(revision) || signal.aborted) return;
    const page = occurrencePage(data, snapshot, word);
    rows.value = page.occurrences;
    cursor.value = page.next;
  } catch (e) {
    if (pages.current(revision) && !signal.aborted) pageError.value = (e as Error).message;
  } finally {
    if (pages.current(revision)) pageBusy.value = false;
  }
}
function selectRow(row: Occurrence) {
  emit('append', expanded.value, row.occurrence_id);
}
async function play(row: Occurrence) {
  const token = expanded.value;
  auditions.invalidate();
  discardAudio();
  playing.value = token;
  error.value = '';
  const { revision, signal } = auditions.request();
  try {
    const response = await exactResponse(
      await fetch('/api/mememelder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ snapshot: props.snapshot, steamid: props.steamid, text: token, picks: [{ position: 0, occurrence_id: row.occurrence_id }] }),
      }),
    );
    if (!response.headers.get('Content-Type')?.includes('audio/wav'))
      throw new Error('No word audio returned.');
    const blob = await response.blob();
    if (!auditions.current(revision)) return;
    previewUrl.value = URL.createObjectURL(blob);
    // Native media controls retain keyboard-accessible replay and volume.
    await nextTick();
    if (!auditions.current(revision) || signal.aborted) return;
    await audio.value?.play();
  } catch (e) {
    if (auditions.current(revision) && !signal.aborted) {
      error.value = (e as Error).message;
      playing.value = '';
    }
  }
}
onBeforeUnmount(() => {
  clearTimeout(timer);
  requests.invalidate();
  pages.invalidate();
  auditions.invalidate();
  discardAudio();
});
</script>
<template>
  <section class="recorded-vocabulary" aria-labelledby="recorded-vocabulary-title">
    <h3 id="recorded-vocabulary-title" class="sr-only">Words you can use</h3>
    <label for="recorded-word-filter" class="sr-only">Filter recorded words</label>
    <input id="recorded-word-filter" v-model="filter" type="search" maxlength="80"
      autocomplete="off" placeholder="Filter words…" />
    <p v-if="busy" role="status" class="hint">Finding words…</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <ul v-if="words.length" class="take-cloud" aria-label="Playable recorded words">
      <li v-for="word in words" :key="word.token" :class="{ 'take-open': expanded === word.token }">
        <button type="button" class="take-word" :aria-expanded="expanded === word.token"
          :aria-controls="expanded === word.token ? 'recording-takes' : undefined"
          @click="toggleWord(word.token)">{{ word.token }} <small>×{{ word.count.toLocaleString() }}</small></button>
        <section v-if="expanded === word.token" id="recording-takes" class="recording-takes"
          :aria-label="`Recordings of ${word.token}`" :aria-busy="pageBusy">
          <p v-if="pageBusy" role="status" class="hint">Loading recordings…</p>
          <div v-if="pageError" class="error"><p role="alert">{{ pageError }}</p>
            <button type="button" :disabled="pageBusy" @click="loadPage">Retry recordings</button></div>
          <table v-if="rows.length">
            <caption class="sr-only">Choose an exact recording of {{ word.token }}</caption>
            <thead><tr><th scope="col">Recording</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
            <tbody><tr v-for="(row, index) in rows" :key="row.occurrence_id" @click="selectRow(row)">
              <td><span class="take-context">{{ row.map || 'Unknown map' }}<template v-if="row.recorded_at"> · <time :datetime="utcInstant(row.recorded_at)" :title="localTimestampTitle(row.recorded_at)" :aria-label="localTimestampTitle(row.recorded_at)">{{ localTimestamp(row.recorded_at) }}</time></template></span>
                <span class="take-excerpt">{{ row.transcript || row.text }}</span></td>
              <td class="take-actions"><button type="button" :aria-label="`Preview ${word.token} recording ${index + 1}`" @click.stop="play(row)"><PlayIcon /></button>
                <button type="button" :aria-label="`Select ${word.token} recording ${index + 1}`" @click.stop="selectRow(row)">Select</button></td>
            </tr></tbody>
          </table>
          <p v-else-if="!pageBusy && !pageError" class="hint">No recordings available.</p>
          <button v-if="cursor" type="button" :disabled="pageBusy" @click="loadPage">Next recordings</button>
          <figure v-if="previewUrl" class="word-audition"><figcaption class="sr-only">Recorded word: {{ playing }}</figcaption>
            <audio :ref="setAudio" :src="previewUrl" :muted="siteMuted" @volumechange="syncNativeMute" controls preload="metadata" aria-label="Recorded take preview" /></figure>
        </section>
      </li>
    </ul>
    <p v-else-if="!busy && !error" class="hint">No recorded words{{ filter ? ' match this prefix' : ' available' }}.</p>
  </section>
</template>
