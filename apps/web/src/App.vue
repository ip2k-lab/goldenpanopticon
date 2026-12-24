<script setup lang="ts">
import LocalTime from './LocalTime.vue';
import { localDateBoundary, localDateInput, searchDateParams } from './local-time';
import TablePager from "./TablePager.vue";
import ArchiveSuggestion from "./ArchiveSuggestion.vue";
import RoundTimeInput from "./RoundTimeInput.vue";
import { computed, nextTick, onMounted, onBeforeUnmount, reactive, ref, watch } from 'vue';
import Cart from './Cart.vue';
import FestiveTitle from './FestiveTitle.vue';
import { siteMuted } from './site-audio';
import MememelderPage from './MememelderPage.vue';
import PlayerDirectory from './PlayerDirectory.vue';
import SpeakerWords from './SpeakerWords.vue';
import githubIcon from './assets/mark-github.svg?no-inline';
import WordCloud from './WordCloud.vue';
import CloudSpeakerPicker from './CloudSpeakerPicker.vue';
import SpeakerProfile from './SpeakerProfile.vue';
import TranscriptReader from './TranscriptReader.vue';
import SessionDirectory from './SessionDirectory.vue';
import { roundTimeInput, roundTimeMilliseconds } from './round-time';
import { RemixRevision } from './remix-state';
import { homeHref, homeParams, readRoute, type TranscriptRouteFilters } from './routes';
import RecordingsTable from './RecordingsTable.vue';
import { transcriptHref } from './transcript-state';
import './remix.css';

const optOutContact = import.meta.env.VITE_OPT_OUT_CONTACT || 'the site operator';
type Clip = {
  clip_id: string;
  speaker_name: string;
  steam_id: string | null;
  transcript: string;
  map: string;
  demo_id: string;
  demo_time_ms: number | string | null;
  recorded_at: string | null;
  recorded_at_basis?: string;
  round_time_ms: number | string | null;
  duration_ms: number;
  identity_state: string;
  quality: string;
};
type Results = {
  status?: 'empty';
  clips: Clip[];
  count: number;
  bytes: number;
  token: string;
  next: string | null;
  expires: string;
  snapshot: string;
};
const initial = new URLSearchParams(location.search);
function currentRoute() {
  if (location.hash === '#screenplay') {
    const url = new URL(location.href);
    url.hash = 'sessions';
    window.history.replaceState(window.history.state, '', url);
  }
  return readRoute(location.hash, location.search);
}
const route = ref(currentRoute());
const homeScope = ref(homeParams(location.hash).toString());
const homeSection = ref(location.hash.startsWith('#lines') ? 'lines' : 'sessions');
function rememberHome() {
  if (route.value.kind === 'home') {
    homeScope.value = homeParams(location.hash).toString();
    homeSection.value = location.hash.startsWith('#lines') ? 'lines' : 'sessions';
    if (homeSection.value === 'lines') void focusLines();
  }
}
const sessionsHref = computed(() => homeHref('sessions', new URLSearchParams(homeScope.value)));
const linesHref = computed(() => homeHref('lines', new URLSearchParams(homeScope.value)));
async function focusLines() {
  await nextTick();
  if (route.value.kind !== 'home' || !location.hash.startsWith('#lines')) return;
  const heading = document.getElementById('lines');
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'start' });
}
function navigationClicked(event: MouseEvent) {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.currentTarget as HTMLAnchorElement;
  // An unchanged fragment emits no hashchange. Re-activating the current
  // destination should still move keyboard focus from the menu to its content.
  if (location.hash === anchor.hash) {
    event.preventDefault();
    void focusDestination();
  }
}
onMounted(() => { if (homeSection.value === 'lines') void focusLines(); });
async function hashChanged() {
  const previous = route.value;
  route.value = currentRoute();
  rememberHome();
  document.querySelectorAll('audio').forEach((audio) => audio.pause());
  // Choosing another session on the same profile loads its sides in place.
  if (previous.kind === 'speaker' && route.value.kind === 'speaker' && previous.speakerId === route.value.speakerId) {
    await nextTick();
    document.getElementById('speaker-sides')?.scrollIntoView({ block: 'start' });
    return;
  }
  await focusDestination();
}
async function focusDestination() {
  await nextTick();
  if (route.value.kind === 'archive') {
    document.getElementById('query')?.focus({ preventScroll: true });
  } else if (route.value.kind === 'home' && homeSection.value === 'lines') {
    await focusLines();
  } else {
    window.scrollTo({ top: 0, behavior: 'instant' });
    document.getElementById('route-view')?.focus({ preventScroll: true });
  }
}
window.addEventListener('hashchange', hashChanged);
function openTranscript(filters: TranscriptRouteFilters) {
  location.hash = transcriptHref(filters);
}
const cloudScope = ref<'speaker' | 'demo' | 'day'>('speaker');
const cloudValue = ref('');
const fields = reactive({
  demoId: initial.get('demoId') ?? '',
  q: initial.get('q') ?? '',
  speaker: initial.get('speaker') ?? '',
  steamId: initial.get('steamId') ?? '',
  from: initial.get('from') ?? '',
  to: initial.get('to') ?? '',
  map: initial.get('map') ?? '',
  roundFrom: roundTimeInput(initial.get('roundFrom')),
  roundTo: roundTimeInput(initial.get('roundTo')),
});
const fromInput = computed({ get: () => localDateInput(fields.from), set: (day: string) => { fields.from = day ? localDateBoundary(day) : ''; } });
const toInput = computed({ get: () => localDateInput(fields.to), set: (day: string) => { fields.to = day ? localDateBoundary(day) : ''; } });
const activeSearchBounds = computed(() => searchDateParams(new URLSearchParams({from: fields.from, to: fields.to})));
const hasAdvancedFilters = computed(() => Object.entries(fields).some(([key, value]) => key !== 'q' && value !== ''));
const advancedInitiallyOpen = hasAdvancedFilters.value;
function resetAdvancedFields() {
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    if (key !== 'q') fields[key] = '';
  }
}
function clearFilters() {
  resetAdvancedFields();
  document.getElementById('query')?.focus();
  void search();
}
type LineSpeaker = { steamId: string; name: string };
const homeLineSpeaker = ref<LineSpeaker>();
const archiveLineSpeaker = ref<LineSpeaker>();
const lineSpeaker = computed(() => route.value.kind === 'home' ? homeLineSpeaker.value :
  fields.steamId ? { steamId: fields.steamId, name: archiveLineSpeaker.value?.steamId === fields.steamId
    ? archiveLineSpeaker.value.name : fields.steamId } : undefined);
function filterLinesBySpeaker(speaker: LineSpeaker) {
  if (route.value.kind === 'home') homeLineSpeaker.value = speaker;
  else { fields.steamId = speaker.steamId; archiveLineSpeaker.value = speaker; }
  resetLinesForPlayerFilter();
  void search();
}
function clearLineSpeaker() {
  if (route.value.kind === 'home') homeLineSpeaker.value = undefined;
  else { fields.steamId = ''; archiveLineSpeaker.value = undefined; }
  resetLinesForPlayerFilter();
  void search();
}
function resetLinesForPlayerFilter() {
  recordingsTable.value?.clear();
  result.value = undefined;
  history.value = [];
  cursor.value = '';
}
const result = ref<Results>();
const recordings = computed(() => (result.value?.clips ?? []).map(clip => ({...clip, audio_url: '/api/clips/' + encodeURIComponent(clip.clip_id) + '/audio?' + new URLSearchParams({token:result.value?.token ?? ''})})));
const recordingsTable = ref<InstanceType<typeof RecordingsTable>>();
const busy = ref(false);
type PageMove = 'search' | 'next' | 'previous';
const failure = ref<{ message: string; retry?: PageMove; action?: string }>();
const history = ref<string[]>([]);
const cursor = ref('');
const searches = new RemixRevision();
async function search(move: PageMove = 'search', retry = false) {
  const paging = move !== 'search';
  const next = move === 'next' ? result.value?.next : move === 'previous' ? history.value.at(-1) : '';
  if (typeof next !== 'string' || (paging && !result.value)) return;
  const home = route.value.kind === 'home';
  const submitted = home ? new URLSearchParams(homeDates.value) : new URLSearchParams(Object.entries(fields).filter(([, value]) => value));
  if (home && homeLineSpeaker.value) submitted.set('steamId', homeLineSpeaker.value.steamId);
  searches.invalidate();
  const { revision, signal } = searches.request();
  busy.value = true;
  failure.value = undefined;
  try {
    if (!paging) {
      for (const key of ['roundFrom', 'roundTo']) {
        const input = submitted.get(key);
        if (!input) continue;
        const ms = roundTimeMilliseconds(input);
        if (ms === null) {
          failure.value = { message: 'Enter round time as minutes:seconds, for example 1:30.' };
          return;
        }
        submitted.set(key, String(ms));
      }
    }
    const p =
      paging && result.value
        ? new URLSearchParams({ token: result.value.token, cursor: next })
        : searchDateParams(submitted, home);
    if (home) p.set('limit', '50');
    // Home Lines list newest first; the signed token carries the order to later pages.
    if (home && !p.has('token')) p.set('order', 'newest');
    const response = await fetch('/api/search?' + p, { signal });
    if (!searches.current(revision)) return;
    if (!response.ok) {
      if (response.status === 409 || response.status === 410 || (paging && response.status === 400)) {
        recordingsTable.value?.clear();
        result.value = undefined;
        cursor.value = '';
        history.value = [];
        failure.value = { message: 'These results are out of date.', retry: 'search', action: 'Refresh results' };
      } else if (response.status === 400) {
        failure.value = { message: 'Check your search terms and filters, then search again.' };
      } else {
        failure.value = { message: response.status === 429 ? 'Too many requests. Try again shortly.' : 'Couldn’t load recordings.', retry: move };
      }
      return;
    }
    const data: Results = await response.json();
    const firstLoad = !result.value;
    if (!searches.current(revision)) return;
    recordingsTable.value?.clear();
    result.value = data;
    if (move === 'next') history.value.push(cursor.value);
    if (move === 'previous') history.value.pop();
    cursor.value = next;
    if (paging || retry) {
      await nextTick();
      if (!searches.current(revision)) return;
      const target = document.getElementById('result-lines') ?? document.getElementById('results-heading');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'start' });
    }
    if (firstLoad && home && homeSection.value === 'lines') await focusLines();
    if (firstLoad && !retry && route.value.kind === 'archive') {
      await nextTick();
      if (location.hash) document.getElementById('query')?.focus({ preventScroll: true });
    }
    if (!paging) {
      history.value = [];
      const query = submitted.size ? '?' + submitted : '';
      if (!home && route.value.kind === 'archive' && location.search !== query)
        window.history.replaceState(null, '', location.pathname + query + location.hash);
    }
  } catch (e) {
    if (searches.current(revision) && !signal.aborted) {
      failure.value = e instanceof RangeError
        ? { message: 'Enter a valid date in the search filters.' }
        : { message: 'Couldn’t load recordings.', retry: move };
    }
  } finally {
    if (searches.current(revision)) busy.value = false;
  }
}
function cloudSearch(filters: {
  q: string;
  steamId?: string;
  demoId?: string;
  from?: string;
  to?: string;
}) {
  resetAdvancedFields();
  fields.q = filters.q;
  fields.steamId = filters.steamId ?? '';
  fields.demoId = filters.demoId ?? '';
  fields.from = filters.from ?? '';
  fields.to = filters.to ?? '';
  void search();
}
onBeforeUnmount(() => {
  window.removeEventListener('hashchange', hashChanged);
  searches.invalidate();
});
const homeDates = computed(() => {
  // Explicit instants pass through; legacy directory date-only bounds remain inclusive UTC days.
  if (route.value.kind !== 'home') return '';
  const params = homeParams(location.hash);
  const dates = new URLSearchParams();
  for (const key of ['from', 'to']) {
    const value = params.get(key);
    if (value) dates.set(key, value);
  }
  return dates.toString();
});
watch(() => route.value.kind === 'home' ? 'home?' + homeDates.value : route.value.kind,
  () => {
    searches.invalidate();
    recordingsTable.value?.clear();
    result.value = undefined;
    history.value = [];
    cursor.value = '';
    failure.value = undefined;
    busy.value = false;
    if (route.value.kind === 'home' || route.value.kind === 'archive') void search();
  }, { immediate: true });
</script>
<template>
  <main>
    <header class="site-header">
      <img class="site-logo" src="/panopticon-logo.png" alt="" width="54" height="54" />
      <FestiveTitle />
      <span class="header-team" aria-hidden="true">
        <svg viewBox="0 0 800 369" preserveAspectRatio="xMaxYMax meet" focusable="false">
          <image href="/art/red-team.webp" width="800" height="400" />
        </svg>
      </span>
      <div class="header-cart"><Cart /></div>
    </header>
    <nav class="workspace-nav" aria-label="Archive tools">
      <a :href="sessionsHref" @click="navigationClicked" :aria-current="route.kind === 'home' ? (homeSection === 'sessions' ? 'page' : undefined) : route.kind === 'transcript' ? 'page' : undefined">Sessions</a>
      <a :href="linesHref" @click="navigationClicked" :aria-current="route.kind === 'home' && homeSection === 'lines' ? 'location' : undefined">Lines</a>
      <a href="#archive-search" @click="navigationClicked" :aria-current="route.kind === 'archive' ? 'page' : undefined">Search</a>
      <a href="#players" @click="navigationClicked" :aria-current="['players','speaker','words'].includes(route.kind) ? 'page' : undefined">Players</a>
      <a href="#mememelder" @click="navigationClicked" :aria-current="route.kind === 'mememelder' ? 'page' : undefined">Mememelder</a>
      <a href="https://github.com/ip2k-lab/goldenpanopticon" class="repo-link" aria-label="GitHub repository" title="GitHub repository"><img :src="githubIcon" alt="" width="20" height="20"></a>
    </nav>
    <div id="route-view" tabindex="-1" v-if="route.kind !== 'archive'">
      <SessionDirectory v-if="route.kind === 'home'" @scope-change="rememberHome" />
      <PlayerDirectory v-else-if="route.kind === 'players'" />
      <MememelderPage v-else-if="route.kind === 'mememelder'" />
      <SpeakerWords v-else-if="route.kind === 'words'" :speaker-id="route.speakerId" />
      <SpeakerProfile v-else-if="route.kind === 'speaker'" :speaker-id="route.speakerId" :demo-id="route.demoId" />
      <TranscriptReader
        v-else-if="route.kind === 'transcript'"
        :filters="route.filters"
        @navigate="openTranscript"
      />
      <section v-else-if="route.kind === 'invalid'" aria-label="Unavailable view">
        <h2>This link is incomplete.</h2>
        <p class="hint">
          A speaker profile needs a valid SteamID64. A transcript needs a speaker, demo, or
          recording day.
        </p>
        <a href="#archive-search">Return to recordings</a>
      </section>
    </div>
    <div v-if="route.kind === 'archive' || route.kind === 'home'">
      <form v-if="route.kind === 'archive'" id="archive-search" @submit.prevent="search()">
        <label for="query">Search transmissions</label>
        <div class="search">
          <input
            id="query"
            v-model="fields.q"
            type="search"
            placeholder='Keywords or "quoted phrase"'
          />
          <button type="submit" class="archive-search-submit" :disabled="busy"
            :aria-busy="busy" aria-label="Search archive" title="Search archive">
            <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <circle cx="9.5" cy="9.5" r="6.3" fill="none" stroke="currentColor" stroke-width="3.2" />
              <path d="m13 15.2 2.4-2.4 7 6.6-3 3z" fill="currentColor" />
            </svg>
          </button>
        </div>
        <details :open="advancedInitiallyOpen">
          <summary>Advanced filters</summary>
          <div class="filters">
            <ArchiveSuggestion v-model="fields.speaker" kind="speaker" label="Speaker handle" />
            <ArchiveSuggestion v-model="fields.steamId" kind="steamId" label="SteamID64" placeholder="17 digits" />
            <p v-if="fields.from || fields.to">Active interval:
              <template v-if="fields.from">from <LocalTime :value="activeSearchBounds.get('from')" /> (inclusive)</template>
              <template v-if="fields.to"> before <LocalTime :value="activeSearchBounds.get('to')" /> (exclusive)</template>
            </p>
            <label>Recorded from (local, inclusive)<input v-model="fromInput" type="date" /></label
            ><label>Recorded before (local, exclusive)<input v-model="toInput" type="date" /></label>
            <ArchiveSuggestion v-model="fields.demoId" kind="demoId" label="Demo ID" placeholder="Demo ID" />
            <ArchiveSuggestion v-model="fields.map" kind="map" label="Map" placeholder="Map name" />
            <RoundTimeInput v-model="fields.roundFrom" label="Round time from" />
            <RoundTimeInput v-model="fields.roundTo" label="Round time before" />
          </div>
        </details>
        <button v-if="hasAdvancedFilters" class="clear-filters" type="button" @click="clearFilters">Clear filters</button>
      </form>
      <div v-if="route.kind === 'home'" class="home-recordings-heading"><h2 id="lines" tabindex="-1">Lines</h2></div>
      <p v-if="busy && !result" role="status">Loading recordings…</p>
      <div v-if="failure" class="error">
        <p role="alert">{{ failure.message }}</p>
        <button v-if="failure.retry" type="button" @click="search(failure.retry, true)">{{ failure.action ?? 'Try again' }}</button>
      </div>
      <section v-if="result" class="search-results" aria-label="Search results" :aria-busy="busy">
        <div v-if="route.kind === 'archive'" class="results-heading">
          <div>
            <h2 id="results-heading" tabindex="-1">
              {{
                result.status === 'empty'
                  ? 'No recordings published yet'
                  : result.count.toLocaleString() + ' transmissions'
              }}
            </h2>
          </div>
        </div>

        <details
          v-if="result.snapshot && route.kind === 'archive'"
          id="word-cloud-controls"
          class="cloud-controls"
        >
          <summary>Explore recorded words</summary>
          <p class="hint">
            Choose a speaker, demo, or UTC day to see their most recorded words. Select a word to
            search its recordings.
          </p>
          <div class="filters">
            <label
              >Cloud scope<select v-model="cloudScope" @change="cloudValue = ''">
                <option value="speaker">Speaker</option>
                <option value="demo">Demo</option>
                <option value="day">Day (UTC)</option>
              </select></label
            >
            <CloudSpeakerPicker v-if="cloudScope === 'speaker'" v-model="cloudValue" :snapshot="result.snapshot" />
            <label v-else>{{ cloudScope === 'demo' ? 'Demo ID' : 'Recording day' }}
              <input v-model="cloudValue" :type="cloudScope === 'day' ? 'date' : 'text'" placeholder="synthetic-demo" />
            </label>
          </div>
          <WordCloud
            v-if="cloudValue"
            :snapshot="result.snapshot"
            :scope="cloudScope"
            :value="cloudValue"
            @select="cloudSearch"
            @refresh="search()"
          />
          <a
            v-if="cloudValue"
            class="scope-transcript"
            :href="
              transcriptHref(
                cloudScope === 'speaker'
                  ? { steamId: cloudValue }
                  : cloudScope === 'demo'
                    ? { demoId: cloudValue }
                    : { day: cloudValue },
              )
            "
            >Read this {{ cloudScope === 'day' ? 'day’s' : cloudScope + '’s' }} transcript</a
          >
        </details>
        <p v-if="!result.clips.length" class="empty">
          {{
            result.status === 'empty'
              ? 'The archive is ready. Recordings will appear here after the first publication.'
              : 'No transmissions match. Try fewer filters or another phrase.'
          }}
        </p>
        <p v-if="lineSpeaker" class="line-speaker-chip">
          <span>Player: {{ lineSpeaker.name }} ({{ lineSpeaker.steamId }})</span>
          <button type="button" :aria-label="'Clear player filter for ' + lineSpeaker.name" @click="clearLineSpeaker">×</button>
        </p>
        <RecordingsTable ref="recordingsTable" :clips="recordings" :snapshot="result.snapshot" filter-speaker @filter-speaker="filterLinesBySpeaker" />
        <TablePager v-if="result.clips.length" label="Results pages"
          :count="result.clips.length" :total="result.count" :previous="!!history.length"
          :next="!!result.next" :busy="busy" @previous="search('previous')" @next="search('next')" />
      </section>
    </div>
    <footer class="archive-footer">
      <span>To opt out of the public archive, contact {{ optOutContact }} with your Steam ID.</span>
      <label><input type="checkbox" v-model="siteMuted"> Mute</label>
    </footer>
  </main>
</template>

<style scoped>
.line-speaker-chip { display: flex; align-items: center; gap: .5rem; width: fit-content; max-width: 100%; padding: .25rem .5rem; border: 1px solid var(--line-strong); border-radius: 4px; overflow-wrap: anywhere; }
.line-speaker-chip button { flex: none; min-width: 32px; min-height: 32px; padding: 2px; }
</style>
