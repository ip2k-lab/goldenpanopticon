<script setup lang="ts">
import SessionDateInput from "./SessionDateInput.vue";
import { homeHref, homeParams, isHomeHash } from './routes';
import LocalTime from "./LocalTime.vue";
import { utcInstant, localTimestampTitle, localDateBoundary, localDateInput, searchDateParams } from "./local-time";
import TablePager from "./TablePager.vue";
import PlayerMeter from "./PlayerMeter.vue";
import { onMounted, onBeforeUnmount, ref } from 'vue';
import { transcriptHref } from './transcript-state';
import { noteWatchLink, showsWatch, watchHref } from './watch-link';
const emit = defineEmits<{ scopeChange: [] }>();
const props = withDefaults(defineProps<{apiBase?: string}>(), {apiBase:''});
type Session = {demo_id:string; recorded_at:string|null; map:string|null; active_players?:number|null; average_players?:number|null; lines?:number|null; watchable?:boolean; demo_url?:string};
type Result = {sessions:Session[]; total:number; page:number; next:boolean; token:string; players_scale?:number|null; watch_link?:boolean};
const activeBounds = ref(new URLSearchParams());
const from = ref(''), to = ref(''), result = ref<Result>(), loading = ref(false), error = ref(''), notice = ref('');
let request = 0;
let controller:AbortController | undefined;
function params() { return homeParams(location.hash); }
function hashFor(p:URLSearchParams) { return homeHref(location.hash.startsWith('#lines') ? 'lines' : 'sessions', p); }
function navigate(p:URLSearchParams) { location.hash = hashFor(p); }
async function load() {
  controller?.abort(); controller = new AbortController();
  let loadedHash = location.hash;
  const signal = controller.signal, current=++request, p=params();
  const isCurrent = () => current === request && location.hash === loadedHash;
  from.value=localDateInput(p.get('from') || ''); to.value=localDateInput(p.get('to') || '');
  if (p.get('to')?.includes('T') && utcInstant(p.get('to'))) to.value=localDateInput(new Date(Date.parse(p.get('to')!) - 1).toISOString());
  activeBounds.value = searchDateParams(p, true);
  const query = new URLSearchParams();
  for (const k of ['from','to','page','token']) if (p.get(k)) query.set(k,p.get(k)!);
  loading.value=true; error.value='';
  try {
    let response = await fetch(`${props.apiBase}/api/sessions?${query}`, {signal});
    if (!isCurrent()) return;
    if ((response.status === 409 || response.status === 410) && query.has('token')) {
      query.delete('token'); query.delete('page');
      const url = new URL(location.href); url.hash=hashFor(query); history.replaceState(history.state,'',url); loadedHash = location.hash; emit('scopeChange');
      notice.value='The session list expired or changed. Showing the latest sessions.';
      response = await fetch(`${props.apiBase}/api/sessions?${query}`, {signal});
    }
    if (!response.ok) throw new Error('Could not load sessions. Please try again.');
    const data:Result = await response.json();
    noteWatchLink(props.apiBase, data);
    if (!isCurrent()) return;
    result.value=data;
    // Retain the bound snapshot in the current history entry so Back returns to the same page.
    if (!query.has('token') || Number(query.get('page') || 0) !== data.page) {
      query.set('token', data.token);
      if (data.page) query.set('page', String(data.page)); else query.delete('page');
      const url = new URL(location.href); url.hash=hashFor(query); history.replaceState(history.state,'',url); loadedHash = location.hash; emit('scopeChange');
    }
  } catch (e) { if (isCurrent()) { result.value=undefined; error.value=e instanceof Error ? e.message : 'Could not load sessions.'; } }
  finally { if (isCurrent()) loading.value=false; }
}
function filter() {
  notice.value=''; const p=new URLSearchParams(); if(from.value)p.set('from',localDateBoundary(from.value)); if(to.value)p.set('to',localDateBoundary(to.value, true));
  if (hashFor(p) === location.hash) void load(); else navigate(p);
}
// Map names break after underscores before they break mid-word.
function mapParts(map:string|null) { return (map || 'Map unknown').split(/(?<=_)/); }
function page(n:number) { const p=params(); p.set('page',String(n)); navigate(p); }
function routeChanged() {
  if (!isHomeHash(location.hash)) { request++; controller?.abort(); return; }
  void load();
}
onMounted(() => { window.addEventListener('hashchange',routeChanged); routeChanged(); });
onBeforeUnmount(() => { request++; controller?.abort(); window.removeEventListener('hashchange',routeChanged); });
</script>
<template>
  <section class="session-directory" aria-labelledby="session-heading">
    <h2 id="session-heading">Select a Session</h2>
    <form class="session-filters" @submit.prevent="filter">
      <label class="date-label" for="sessions-from">From</label>
      <SessionDateInput id="sessions-from" v-model="from" label="From (local)" :maximum="to" />
      <label class="through-label" for="sessions-through"><span>Through</span><span aria-hidden="true">–</span></label>
      <SessionDateInput id="sessions-through" v-model="to" label="Through (local)" :minimum="from" />
      <button type="submit">Filter</button>
    </form>
    <p v-if="activeBounds.has('from') || activeBounds.has('to')">Active interval:
      <template v-if="activeBounds.get('from')">from <LocalTime :value="activeBounds.get('from')" /> (inclusive)</template>
      <template v-if="activeBounds.get('to')"> before <LocalTime :value="activeBounds.get('to')" /> (exclusive)</template>
    </p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="loading" role="status">Loading sessions…</p>
    <p v-else-if="error" role="alert">{{ error }} <button type="button" @click="load">Retry</button></p>
    <template v-else-if="result">
      <p v-if="!result.total">No sessions found for these dates.</p>
      <template v-else>
        <table class="line-table session-list" aria-labelledby="session-heading">
          <colgroup><col class="session-time-col"><col class="session-map-col"><col class="session-players-col"><col class="session-lines-col"><col v-if="result.watch_link === true" class="session-watch-col"></colgroup>
          <thead><tr><th scope="col">Time</th><th scope="col">Map</th>
            <th scope="col" title="Distinct Steam accounts seen in this demo. Bars: players on at once, against the busiest session.">Active Players</th>
            <th scope="col" class="session-lines" title="Voice clips captured in this demo">Lines</th>
            <th v-if="result.watch_link === true" scope="col" class="session-watch">Watch</th></tr></thead>
          <tbody>
            <tr v-for="session in result.sessions" :key="session.demo_id">
              <td><LocalTime :value="session.recorded_at" /></td>
              <td><a :href="transcriptHref({demoId:session.demo_id})"
                     :aria-label="localTimestampTitle(session.recorded_at) + ', ' + (session.map || 'Map unknown') + ', session ' + session.demo_id">
                <template v-for="(part, i) in mapParts(session.map)" :key="i">{{ part }}<wbr></template>
              </a></td>
              <td class="session-players"><span class="session-players-cell">
                <span class="session-count"><template v-if="session.active_players != null">{{ session.active_players }}</template><template v-else><span aria-hidden="true">–</span><span class="sr-only">Unavailable</span></template></span>
                <PlayerMeter :value="session.average_players" :scale="result.players_scale" />
              </span></td>
              <td class="session-lines"><template v-if="session.lines != null">{{ session.lines.toLocaleString() }}</template><template v-else><span aria-hidden="true">–</span><span class="sr-only">Unavailable</span></template></td>
              <td v-if="result.watch_link === true" class="session-watch"><a v-if="showsWatch(result, session)" class="session-watch-link"
                  :href="watchHref(session)" target="_blank" rel="noopener"
                  :aria-label="'Watch ' + (session.map || 'Map unknown') + ', ' + localTimestampTitle(session.recorded_at)">Watch</a></td>
            </tr>
          </tbody>
        </table>
        <TablePager label="Session pages" :count="result.sessions.length" :total="result.total"
          :previous="result.page > 0" :next="result.next"
          @previous="page(result.page-1)" @next="page(result.page+1)" />
      </template>
    </template>
  </section>
</template>
<style scoped>
.session-directory { margin-block: 1.5rem; padding-inline: .5rem; }
.session-filters {
  display: grid;
  grid-template-columns: auto minmax(0, 9rem) auto minmax(0, 9rem) auto;
  width: fit-content;
  max-width: 100%;
  align-items: center;
  gap: .4rem;
  margin: .25rem 0 .6rem;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
}
.session-filters > button {
  box-sizing: border-box;
  min-width: 0;
  height: 2rem;
  margin: 0;
  padding: .15rem .4rem;
  font-size: .875rem;
}
.session-filters :focus-visible { outline-offset: 1px; }
.through-label span:last-child { display: none; }
.session-time-col { width: 17rem; }
.session-map-col { width: 30%; }
.session-list tbody tr { position: relative; }
.session-list a { overflow-wrap: anywhere; font-weight: 700; }
.session-list a::after { content: ''; position: absolute; inset: 0; }
.session-players, .session-lines { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.session-players-cell { display: inline-flex; align-items: center; gap: .5rem; }
.session-players-col { width: 9rem; }
.session-lines-col { width: 5rem; }
.session-lines { text-align: right; }
.session-watch-col { width: 6.5rem; }
.session-watch { padding-left: 1rem; }
/* Above the map link's whole-row overlay, and without one of its own. A bordered chip so it reads as a control. */
.session-list .session-watch-link {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  min-height: 1.75rem;
  padding: .1rem .6rem;
  border: 2px solid var(--cool);
  border-radius: 2px;
  background: var(--field);
  color: var(--cool);
  text-decoration: none;
}
.session-list .session-watch-link::after { content: none; }
.session-list .session-watch-link:hover { background: var(--cool); color: var(--accent-ink); }
.session-count { min-width: 2ch; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
/* 651-780px (a phone in landscape, a small tablet): the timestamp needs about 11.5rem, so the Time, Players and Watch columns give the map name its room back. */
@media (min-width: 651px) and (max-width: 780px) {
  .session-time-col { width: 12rem; }
  .session-players-col { width: 7rem; }
  .session-lines-col { width: 4.5rem; }
  .session-watch-col { width: 5.5rem; }
  .session-watch { padding-left: .6rem; }
}
@media (max-width: 650px) {
  .session-filters { width: 100%; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: .2rem .375rem; }
  .date-label { grid-column: 1; grid-row: 1; }
  .through-label { grid-column: 2; grid-row: 1; }
  .session-filters > :nth-child(2) { grid-column: 1; grid-row: 2; }
  .session-filters > :nth-child(4) { grid-column: 2; grid-row: 2; }
  .session-filters > button { grid-column: 3; grid-row: 2; }
  .session-time-col { width: 34%; }
  .session-map-col { width: auto; }
  .session-players-col { width: 4.75rem; }
  .session-lines-col { width: 3.9rem; }
  .session-watch-col { width: 4.75rem; }
  .session-watch { padding-left: .4rem; }
  .session-list .session-watch-link { padding-inline: .4rem; }
}
/* Below 640px the table headings drop to .73rem (style.css), so Lines and Watch need less room and the map name gets it. */
@media (max-width: 640px) {
  .session-time-col { width: 29%; }
  .session-players-col { width: 4rem; }
  .session-lines-col { width: 3.25rem; }
  .session-watch-col { width: 4.1rem; }
  .session-watch { padding-left: .3rem; }
  .session-list .session-watch-link { padding-inline: .3rem; font-size: .85rem; }
}
</style>
