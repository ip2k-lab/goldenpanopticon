<script setup lang="ts">
import LocalTime from "./LocalTime.vue";
import { localTimestamp, localTimestampTitle } from "./local-time";
import { speakerSidesHref } from './routes';
import { eotlStatsHref } from './eotl-link';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import SpeakerIdentity from './SpeakerIdentity.vue';
import TranscriptReader from './TranscriptReader.vue';
import SpeakerWords from './SpeakerWords.vue';
import RecentRecordings from './RecentRecordings.vue';
import TablePager from './TablePager.vue';

const props = withDefaults(defineProps<{ speakerId: string; demoId?: string; apiBase?: string }>(), { apiBase: '' });
type Profile = {
  steam_id: string; latest_name: string; snapshot: string; eotl_stats_url?: string;
  first_seen: { name: string; recorded_at: string | null; basis?: string };
  clip_count: number; session_count: number; alias_count: number;
  aliases: { name: string; clip_count: number; session_count: number }[];
  sessions: { demo_id: string; map: string | null; recorded_at: string | null; clip_count: number; transcript_href: string }[];
  offset: number; next_offset: number | null; alias_offset: number; next_alias_offset: number | null;
};
type Session = Profile['sessions'][number];
const sideFilters = ref<import('./transcript-state').TranscriptFilters>();
// The newest session with recordings on the first profile response. Paging the
// Starring In table never changes it.
const defaultDemoId = ref<string>();
const knownSessions = new Map<string, Session>();
const readerDemoId = computed(() => props.demoId ?? defaultDemoId.value);
const readerFilters = computed(() => sideFilters.value ?? { steamId: props.speakerId, demoId: readerDemoId.value });
const readerSession = computed(() => readerDemoId.value ? knownSessions.get(readerDemoId.value) : undefined);
const readerTitle = computed(() => {
  const name = profile.value ? profile.value.latest_name || profile.value.first_seen.name : '';
  if (!name) return 'Actor sides';
  const session = readerSession.value;
  return 'Actor sides · ' + name + (session ? ' · ' + (session.map || 'Unknown map') + ' ' + localTimestamp(session.recorded_at) : '');
});
const showReader = computed(() => safeId(props.speakerId) && !error.value &&
  (profile.value ? profile.value.clip_count > 0 && !!readerDemoId.value : !!props.demoId));
const profile = ref<Profile | null>(null);
const loading = ref(false);
const error = ref('');
let controller: AbortController | undefined;
function safeId(value: string) {
  if (!/^\d{17}$/.test(value)) return false;
  const n = BigInt(value) - 76561197960265728n;
  return n > 0n && n <= 4294967295n;
}
async function load(offset = 0, aliasOffset = 0, snapshot?: string) {
  controller?.abort();
  const current = controller = new AbortController();
  loading.value = true;
  error.value = '';
  try {
    if (!safeId(props.speakerId)) throw new Error('This speaker has no known Steam identity.');
    const query = new URLSearchParams({ offset: String(offset), aliasOffset: String(aliasOffset) });
    if (snapshot) query.set('snapshot', snapshot);
    const response = await fetch(`${props.apiBase}/api/speakers/${props.speakerId}?${query}`, { signal: current.signal });
    if (response.status === 404 || response.status === 409) profile.value = null;
    if (!response.ok) throw new Error(response.status === 409
      ? 'This profile snapshot expired. Refresh the profile to continue.'
      : response.status === 404 ? 'This speaker is not available in the archive.' : 'Speaker details are temporarily unavailable.');
    const data = await response.json() as Profile;
    if (!current.signal.aborted) {
      profile.value = data;
      for (const session of data.sessions) knownSessions.set(session.demo_id, session);
      if (!defaultDemoId.value && offset === 0) defaultDemoId.value = data.sessions.find(session => session.clip_count > 0)?.demo_id;
    }
  } catch (failure) {
    if (!current.signal.aborted) error.value = failure instanceof Error ? failure.message : 'Speaker unavailable.';
  } finally {
    if (!current.signal.aborted) loading.value = false;
  }
}
const sidesEl = ref<HTMLElement>();
const sidesHold = ref(0);
let holdTimer: ReturnType<typeof setTimeout> | undefined;
// Switching sessions reloads the reader, which collapses it for a moment. Hold
// its height so the scroll to the reader is not clamped by a shorter page.
watch(readerDemoId, (_next, previous) => {
  sideFilters.value = undefined;
  if (previous === undefined || !sidesEl.value) return;
  sidesHold.value = sidesEl.value.offsetHeight;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => { sidesHold.value = 0; }, 3000);
}, { flush: 'pre' });
watch(() => props.speakerId, () => {
  sideFilters.value = undefined;
  defaultDemoId.value = undefined;
  knownSessions.clear();
  profile.value = null;
  void load();
}, { immediate: true });
onBeforeUnmount(() => { controller?.abort(); clearTimeout(holdTimer); });
</script>
<template>
  <section class="speaker-profile" aria-labelledby="speaker-title">
    <p v-if="loading && !profile" role="status">Loading speaker…</p>
    <p v-if="error" role="alert">{{ error }} <button v-if="safeId(speakerId)" type="button" @click="load()">Refresh</button></p>
    <template v-if="profile">
      <header class="profile-header">
        <SpeakerIdentity :speaker-id="profile.steam_id" :name="profile.latest_name || profile.first_seen.name" :api-base="apiBase" :profile-link="false" :avatar-size="72" avatar-only />
        <div>
          <h1 id="speaker-title">{{ profile.latest_name || profile.first_seen.name }}</h1>
          <p class="identity-links"><a :href="eotlStatsHref(profile.steam_id, profile.eotl_stats_url)" title="EotL player stats" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">{{ profile.steam_id }}</a> · <a :href="`https://steamcommunity.com/profiles/${profile.steam_id}`" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Steam profile <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M2 10 10 2M3 2h7v7" fill="none" stroke="currentColor" stroke-width="1.5" /></svg></a></p>
          <p>{{ profile.first_seen.basis?.includes('session') ? 'First session:' : 'First Recording:' }} <LocalTime :value="profile.first_seen.recorded_at" /></p>
        </div>
      </header>
      <dl class="profile-stats">
        <div><dt>Sessions</dt><dd>{{ profile.session_count.toLocaleString() }}</dd></div>
        <div><dt>Aliases</dt><dd>{{ profile.alias_count.toLocaleString() }}</dd></div>
        <div><dt>Recordings</dt><dd>{{ profile.clip_count.toLocaleString() }}</dd></div>
      </dl>
      <template v-if="profile.clip_count > 0">
      <RecentRecordings :speaker-id="speakerId" :api-base="apiBase" :snapshot="profile.snapshot" :total="profile.clip_count" />
      <SpeakerWords :speaker-id="speakerId" :api-base="apiBase" />
      </template>
    </template>
    <div v-if="showReader" id="speaker-sides" ref="sidesEl" class="speaker-sides" :style="sidesHold ? { minHeight: sidesHold + 'px' } : undefined">
      <TranscriptReader :key="speakerId"
        :filters="readerFilters" :api-base="apiBase" actor-sides :title="readerTitle"
        @navigate="(next) => (sideFilters = next)" />
    </div>
    <template v-if="profile">
      <p v-if="profile.clip_count === 0" class="hint">This player appears in session rosters but has no published recordings.</p>
      <section aria-labelledby="sessions-title">
        <h2 id="sessions-title">Starring In</h2>
        <table class="line-table profile-sessions" aria-labelledby="sessions-title" :aria-busy="loading">
          <colgroup><col class="profile-time-col"><col><col class="profile-count-col"><col class="profile-full-col"></colgroup>
          <thead><tr><th scope="col">Time</th><th scope="col">Map</th><th scope="col" class="profile-count">Lines</th><th scope="col" class="profile-full">Full Session</th></tr></thead>
          <tbody>
            <tr v-for="session in profile.sessions" :key="session.demo_id" :aria-current="session.demo_id === readerDemoId && showReader ? 'true' : undefined" :class="{ 'profile-selected': session.demo_id === readerDemoId && showReader }">
              <td><LocalTime :value="session.recorded_at" /></td>
              <td><a :href="speakerSidesHref(profile.steam_id, session.demo_id)" :aria-label="(session.map || 'Unknown map') + ', ' + localTimestampTitle(session.recorded_at) + ', session ' + session.demo_id">{{ session.map || 'Unknown map' }}</a></td>
              <td class="profile-count">{{ session.clip_count.toLocaleString() }}</td>
              <td class="profile-full"><a :href="session.transcript_href" :aria-label="'Full session, ' + (session.map || 'Unknown map') + ', ' + localTimestampTitle(session.recorded_at)">Full Session</a></td>
            </tr>
            <tr v-if="!profile.sessions.length"><td colspan="4">No sessions found.</td></tr>
          </tbody>
        </table>
        <TablePager label="Starring In pages" :count="profile.sessions.length" :total="profile.session_count" :previous="profile.offset > 0" :next="profile.next_offset !== null" :busy="loading" @previous="load(Math.max(0, profile.offset - 50), profile.alias_offset, profile.snapshot)" @next="load(profile.next_offset!, profile.alias_offset, profile.snapshot)" />
      </section>
      <section aria-labelledby="aliases-title">
        <h2 id="aliases-title">Aliases</h2>
        <table class="line-table profile-aliases" aria-labelledby="aliases-title" :aria-busy="loading">
          <colgroup><col><col class="profile-count-col"><col class="profile-count-col"></colgroup>
          <thead><tr><th scope="col">Alias</th><th scope="col" class="profile-count">Sessions</th><th scope="col" class="profile-count">Recordings</th></tr></thead>
          <tbody>
            <tr v-for="alias in profile.aliases" :key="alias.name">
              <th scope="row">{{ alias.name }}</th>
              <td class="profile-count">{{ alias.session_count.toLocaleString() }}</td>
              <td class="profile-count">{{ alias.clip_count.toLocaleString() }}</td>
            </tr>
            <tr v-if="!profile.aliases.length"><td colspan="3">No aliases found.</td></tr>
          </tbody>
        </table>
        <TablePager label="Alias pages" :count="profile.aliases.length" :total="profile.alias_count" :previous="profile.alias_offset > 0" :next="profile.next_alias_offset !== null" :busy="loading" @previous="load(profile.offset, Math.max(0, profile.alias_offset - 25), profile.snapshot)" @next="load(profile.offset, profile.next_alias_offset!, profile.snapshot)" />
      </section>
    </template>
  </section>
</template>
<style scoped>
.speaker-profile { max-width: 100%; }
.speaker-profile :deep(.speaker-words > .hint) { display: none; }
.profile-header { display: flex; align-items: center; gap: 1.2rem; min-width: 0; }
.profile-header > .speaker-identity { flex-shrink: 0; }
.profile-header > div { min-width: 0; }
.profile-header h1 { margin: 0 0 .35rem; font-size: clamp(2rem, 5vw, 3rem); overflow-wrap: anywhere; }
.profile-header p { margin: .35rem 0; }
.identity-links { overflow-wrap: anywhere; }
.profile-stats { display: flex; gap: 2rem; flex-wrap: wrap; margin: 1.2rem 0; }
.profile-stats > div { display: flex; gap: .5rem; align-items: baseline; }
.profile-stats dt { color: var(--muted, #665c4e); }
.profile-stats dd { margin: 0; font-weight: 700; font-variant-numeric: tabular-nums; }
.profile-sessions, .profile-aliases { margin-block: .5rem; }
.profile-sessions td, .profile-aliases th { overflow-wrap: anywhere; }
.profile-time-col { width: 40%; }
.profile-count-col { width: 7rem; }
.profile-full-col { width: 7.5rem; }
.line-table .profile-full { text-align: right; white-space: nowrap; }
.profile-sessions tr.profile-selected td { background: color-mix(in srgb, currentColor 8%, transparent); font-weight: 600; }
.speaker-sides { scroll-margin-top: .5rem; }
.line-table .profile-count { text-align: right; font-variant-numeric: tabular-nums; }
.profile-aliases tbody th { color: inherit; font: inherit; text-transform: none; letter-spacing: normal; }
@media (max-width: 520px) {
  .profile-count-col { width: 5.3rem; }
  .profile-full-col { width: 4.6rem; }
  .line-table .profile-full { white-space: normal; }
  .profile-stats { gap: .8rem 1.2rem; }
}
</style>
