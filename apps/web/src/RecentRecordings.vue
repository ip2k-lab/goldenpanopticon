<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import RecordingsTable from './RecordingsTable.vue';
import TablePager from './TablePager.vue';
import type { TranscriptPage } from './transcript-state';

const props = withDefaults(defineProps<{ speakerId: string; apiBase?: string; snapshot: string; total: number }>(), { apiBase: '' });
const page = ref<TranscriptPage>();
const busy = ref(false);
const error = ref('');
const table = ref<InstanceType<typeof RecordingsTable>>();
let controller: AbortController | undefined;

async function load(cursor?: string) {
  controller?.abort();
  const current = controller = new AbortController();
  busy.value = true;
  error.value = '';
  table.value?.clear();
  const query = new URLSearchParams({ steamId: props.speakerId, limit: '25' });
  if (cursor && page.value) {
    query.set('cursor', cursor);
    query.set('token', page.value.token);
  }
  try {
    const endpoint = `${props.apiBase}/api/speakers/${encodeURIComponent(props.speakerId)}/voice`;
    const response = await fetch(`${endpoint}?${query}`, { signal: current.signal });
    if (!response.ok) throw new Error('Couldn’t load recent recordings. Try again.');
    const next = await response.json() as TranscriptPage;
    if (!current.signal.aborted) page.value = next;
  } catch (cause) {
    if (!current.signal.aborted)
      error.value = cause instanceof Error ? cause.message : 'Couldn’t load recent recordings.';
  } finally {
    if (!current.signal.aborted) busy.value = false;
  }
}
watch(() => props.speakerId, () => {
  page.value = undefined;
  void load();
}, { immediate: true });
onBeforeUnmount(() => controller?.abort());
</script>
<template>
  <section aria-label="Recent recordings">
    <p v-if="busy" role="status">Loading recordings…</p>
    <p v-if="error" role="alert">{{ error }} <button type="button" @click="load()">Retry</button></p>
    <template v-if="page">
      <p v-if="!page.lines.length">No recordings found.</p>
      <RecordingsTable ref="table" :clips="page.lines" :snapshot="page.snapshot" :api-base="apiBase" />
      <TablePager label="Recent recordings pages" :count="page.lines.length" :total="page.snapshot === snapshot ? total : null" :previous="!!page.previous" :next="!!page.next" :busy="busy" @previous="load(page.previous!)" @next="load(page.next!)" />
    </template>
  </section>
</template>
