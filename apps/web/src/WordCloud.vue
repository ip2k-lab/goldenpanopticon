<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import ArchiveInterval from './ArchiveInterval.vue';
import WordFrequency from './WordFrequency.vue';
type Scope = 'speaker' | 'demo' | 'day';
type Cloud = {
  totalTokens: number;
  distinctTokens: number;
  words: { token: string; count: number }[];
};
const props = defineProps<{ snapshot: string; scope: Scope; value: string }>();
const emit = defineEmits<{
  refresh: [];
  select: [filters: { q: string; steamId?: string; demoId?: string; from?: string; to?: string }];
}>();
const cloud = ref<Cloud>();
const error = ref<'unavailable' | 'expired' | ''>('');
const busy = ref(false);
let controller: AbortController | undefined;
async function load() {
  controller?.abort();
  busy.value = false;
  cloud.value = undefined;
  error.value = '';
  if (!props.value) return;
  const current = new AbortController();
  controller = current;
  busy.value = true;
  try {
    const response = await fetch(
      '/api/cloud?' +
        new URLSearchParams({ snapshot: props.snapshot, scope: props.scope, value: props.value }),
      { signal: current.signal },
    );
    if (current.signal.aborted || controller !== current) return;
    if ([403, 404, 409, 410].includes(response.status)) {
      error.value = 'expired';
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!current.signal.aborted && controller === current) cloud.value = data;
  } catch {
    if (!current.signal.aborted) error.value = 'unavailable';
  } finally {
    if (!current.signal.aborted) busy.value = false;
  }
}
watch(() => [props.snapshot, props.scope, props.value], load, { immediate: true });
onBeforeUnmount(() => controller?.abort());
function select(token: string) {
  const filters: { q: string; steamId?: string; demoId?: string; from?: string; to?: string } = {
    q: '"' + token + '"',
  };
  if (props.scope === 'speaker') filters.steamId = props.value;
  else if (props.scope === 'demo') filters.demoId = props.value;
  else {
    filters.from = props.value + 'T00:00:00.000Z';
    filters.to = new Date(Date.parse(props.value + 'T00:00:00Z') + 86400000)
      .toISOString()
      ;
  }
  emit('select', filters);
}
</script>
<template>
  <section class="word-cloud" aria-label="Recorded word frequencies" :aria-busy="busy">
    <h3>
      {{
        scope === 'speaker'
          ? 'Words from this speaker'
          : scope === 'demo'
            ? 'Words in this demo'
            : 'Words on this UTC day'
      }}
    </h3>
    <p v-if="scope === 'day'">Archive interval: <ArchiveInterval :day="value" /></p>
    <p class="hint">
      Transcript word occurrences, including repeated words. Select a word to find matching
      transmissions.
    </p>
    <p v-if="busy" role="status">Counting recorded words…</p>
    <div v-if="error">
      <p role="alert">{{ error === 'expired' ? 'These word results are out of date.' : 'Couldn’t load recorded words.' }}</p>
      <button type="button" @click="error === 'expired' ? emit('refresh') : load()">{{ error === 'expired' ? 'Refresh results' : 'Try again' }}</button>
    </div>
    <template v-if="cloud"
      ><p class="cloud-total">
        {{ cloud.totalTokens.toLocaleString() }} word occurrences ·
        {{ cloud.distinctTokens.toLocaleString() }} distinct words<span
          v-if="cloud.distinctTokens > 80"
        >
          · Top 80 shown</span
        >
      </p>
      <WordFrequency :words="cloud.words" label="Recorded word frequencies" action="Search matching transmissions" @select="select" />
      <p v-if="!cloud.words.length" class="hint">
        No transcript words in this scope yet.
      </p></template
    >
  </section>
</template>
<style scoped>
.word-cloud {
  margin-top: 28px;
  padding: 22px;
  border: 1px solid var(--line);
  border-radius: 3px;
  min-width: 0;
}
.word-cloud button { scroll-margin-block: 8rem; }
.cloud-total {
  font-size: 0.85rem;
  color: var(--muted);
  line-height: 1.6;
}
@media (max-width: 640px) {
  .word-cloud { padding: 16px; }
}
</style>
