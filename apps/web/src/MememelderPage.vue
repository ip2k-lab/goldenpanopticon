<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import Mememelder from './Mememelder.vue';
const snapshot = ref(''), busy = ref(false), failed = ref(false);
const request = new AbortController();
async function load() {
  busy.value = true;
  failed.value = false;
  try {
    const response = await fetch('/api/search?limit=1', { signal: request.signal });
    if (!response.ok) throw new Error();
    snapshot.value = (await response.json()).snapshot;
  } catch { if (!request.signal.aborted) failed.value = true; }
  finally { busy.value = false; }
}
onBeforeUnmount(() => request.abort());
void load();
</script>
<template>
  <Mememelder v-if="snapshot" :snapshot="snapshot" />
  <section v-else><h2>Mememelder</h2>
    <p v-if="busy" role="status">Loading recordings…</p>
    <p v-else-if="failed" role="alert">Couldn’t load recordings. <button @click="load">Retry</button></p>
    <p v-else>No recordings published yet.</p>
  </section>
</template>
