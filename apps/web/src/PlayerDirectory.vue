<script setup lang="ts">
import TablePager from "./TablePager.vue";
import { onBeforeUnmount, ref, watch } from 'vue';
import SpeakerIdentity from './SpeakerIdentity.vue';
type Player = { steamid: string; name: string | null; clip_count: number };
const query = ref('');
const players = ref<Player[]>([]);
const page = ref(0), next = ref(false), busy = ref(false), error = ref('');
let snapshot = '', timer: ReturnType<typeof setTimeout>, active: AbortController | undefined;
async function load(n: number) {
  active?.abort();
  const controller = new AbortController();
  active = controller;
  busy.value = true;
  error.value = '';
  try {
    const params = new URLSearchParams({ q: query.value.trim(), page: String(n) });
    if (n && snapshot) params.set('snapshot', snapshot);
    const response = await fetch('/api/players?' + params, { signal: controller.signal });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (controller.signal.aborted) return;
    players.value = data.players;
    snapshot = data.snapshot ?? '';
    next.value = data.next;
    page.value = n;
  } catch {
    if (!controller.signal.aborted) { players.value = []; error.value = 'Couldn’t load players.'; }
  } finally {
    if (!controller.signal.aborted) busy.value = false;
  }
}
watch(query, () => {
  clearTimeout(timer);
  active?.abort();
  busy.value = true;
  players.value = [];
  timer = setTimeout(() => void load(0), 250);
});
onBeforeUnmount(() => { clearTimeout(timer); active?.abort(); });
void load(0);
</script>
<template>
  <section class="player-directory" aria-labelledby="players-title">
    <h2 id="players-title">Players</h2>
    <label for="player-filter">Filter by player name or SteamID64</label>
    <input id="player-filter" v-model="query" type="search" maxlength="100" autocomplete="off">
    <p v-if="error" role="alert">{{ error }} <button @click="load(0)">Retry</button></p>
    <p v-else-if="busy" role="status">Finding players…</p>
    <p v-else-if="!players.length">No matching players.</p>
    <template v-if="players.length">
      <table class="line-table" aria-label="Players"><thead><tr><th>Player</th><th>SteamID64</th><th>Recordings</th></tr></thead>
        <tbody><tr v-for="player in players" :key="player.steamid">
          <td><SpeakerIdentity :name="player.name || player.steamid" :speaker-id="player.steamid" :avatar-size="24" /></td>
          <td class="player-id">{{ player.steamid }}</td><td>{{ player.clip_count }}</td>
        </tr></tbody>
      </table>
      <TablePager v-if="page || next" label="Player pages" :count="players.length" :busy="busy"
        :previous="page > 0" :next="next" @previous="load(page-1)" @next="load(page+1)" />
    </template>
  </section>
</template>
<style scoped>
#player-filter { margin: .25rem 0 .75rem; max-width: 30rem; }
.player-directory th:first-child { width: 42%; }
.player-directory th:last-child { width: 20%; }
@media (max-width: 640px) {
  .player-directory th:first-child { width: 38%; }
  .player-directory th:last-child { width: 30%; }
}
.player-id { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
</style>
