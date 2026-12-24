<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

type Speaker = { steamid: string; name: string | null; clip_count: number };
const props = defineProps<{ snapshot: string; modelValue: string }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const query = ref(props.modelValue);
const speakers = ref<Speaker[]>([]);
const active = ref(false);
const busy = ref(false);
const error = ref('');
let chosenId = '';
let timer: ReturnType<typeof setTimeout> | undefined;
let controller: AbortController | undefined;
let generation = 0;
watch(() => props.modelValue, (value) => {
  if (value && value !== chosenId && value !== query.value) query.value = value;
  if (!value && !active.value) query.value = '';
});
watch([query, () => props.snapshot, active], () => {
  ++generation;
  controller?.abort();
  clearTimeout(timer);
  speakers.value = [];
  error.value = '';
  busy.value = false;
  if (!active.value || !query.value.trim()) return;
  busy.value = true;
  const current = generation;
  timer = setTimeout(async () => {
    const request = new AbortController();
    controller = request;
    try {
      const params = new URLSearchParams({ q: query.value, snapshot: props.snapshot, limit: '12', purpose: 'cloud' });
      const response = await fetch('/api/mememelder/speakers?' + params, { signal: request.signal });
      if (!response.ok) throw new Error('lookup failed');
      const data = await response.json();
      if (current === generation) speakers.value = data.speakers;
    } catch {
      if (current === generation && !request.signal.aborted) error.value = 'Couldn’t load speakers. Try again.';
    } finally {
      if (current === generation) busy.value = false;
    }
  }, 250);
}, { flush: 'sync' });
function input(event: Event) {
  const value = (event.target as HTMLInputElement).value;
  active.value = true;
  chosenId = '';
  // Preserve direct SteamID64 entry, while all other text is only a lookup.
  emit('update:modelValue', /^\d{17}$/.test(value) ? value : '');
}
function select(speaker: Speaker) {
  active.value = false;
  chosenId = speaker.steamid;
  query.value = speaker.name || speaker.steamid;
  emit('update:modelValue', speaker.steamid);
}
onBeforeUnmount(() => { ++generation; clearTimeout(timer); controller?.abort(); });
</script>
<template>
  <div class="cloud-speaker-picker">
    <label for="cloud-speaker">Filter by player name or SteamID64</label>
    <input id="cloud-speaker" v-model="query" type="search" maxlength="100" autocomplete="off"
      placeholder="Name or SteamID64" @focus="active = true" @input="input" />
    <p v-if="busy" role="status" class="hint">Finding speakers…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <ul v-else-if="active && speakers.length" class="cloud-speaker-results" aria-label="Matching speakers">
      <li v-for="speaker in speakers" :key="speaker.steamid">
        <button type="button" @click="select(speaker)">{{ speaker.name || 'Unknown speaker' }} · {{ speaker.steamid }}</button>
      </li>
    </ul>
    <p v-else-if="active && query.trim() && !busy" class="hint">No matching speakers.</p>
    <p v-if="modelValue" class="hint">Selected SteamID64: {{ modelValue }}</p>
  </div>
</template>
<style scoped>
.cloud-speaker-picker { min-width: 0; }
.cloud-speaker-picker label { display: block; }
.cloud-speaker-results { list-style: none; margin: 8px 0; padding: 0; }
.cloud-speaker-results button { text-align: left; width: 100%; }
</style>
