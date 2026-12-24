<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { checkedResponse, RemixRevision } from './remix-state';
import type { Completion } from './mememelder-vocabulary-state';
const props = defineProps<{ snapshot: string; steamid: string; text: string }>();
const emit = defineEmits<{ choose: [completion: Completion, token: string] }>();
const completion = ref<Completion>(),
  busy = ref(false),
  error = ref('');
const requests = new RemixRevision();
let timer: ReturnType<typeof setTimeout>;
watch(
  [() => props.snapshot, () => props.steamid, () => props.text],
  () => {
    requests.invalidate();
    clearTimeout(timer);
    completion.value = undefined;
    error.value = '';
    busy.value = !!props.text.trim();
    if (!busy.value) return;
    timer = setTimeout(async () => {
      const { revision, signal } = requests.request();
      const body = { snapshot: props.snapshot, steamid: props.steamid, text: props.text };
      try {
        const data: Completion = await (
          await checkedResponse(
            await fetch('/api/mememelder/complete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
              signal,
            }),
          )
        ).json();
        if (requests.current(revision)) {
          if (
            data.snapshot !== body.snapshot ||
            data.steamid !== body.steamid ||
            data.text !== body.text
          )
            throw new Error('Suggestions changed; edit the phrase to retry.');
          completion.value = data;
        }
      } catch (e) {
        if (requests.current(revision) && !signal.aborted) error.value = (e as Error).message;
      } finally {
        if (requests.current(revision)) busy.value = false;
      }
    }, 250);
  },
  { immediate: true, flush: 'sync' },
);
onBeforeUnmount(() => {
  clearTimeout(timer);
  requests.invalidate();
});
</script>
<template>
  <section v-if="busy || error || completion" class="recorded-completion" aria-label="Recorded word autocomplete">
    <span v-if="busy" role="status" class="hint">Checking choices…</span>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <template v-if="completion">
      <ul
        v-if="completion.suggestions.length"
        class="recorded-suggestions"
        aria-label="Observed word choices"
      >
        <li v-for="word in completion.suggestions" :key="word.token">
          <button type="button" @click="emit('choose', completion!, word.token)">
            <span>{{ word.token }}</span
            ><small>{{ word.count.toLocaleString() }}</small>
          </button>
        </li>
      </ul>
      <p v-else class="hint">
        No recorded choices.
      </p>
    </template>
  </section>
</template>
