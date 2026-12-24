<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
const props = defineProps<{ snapshot: string; steamid: string; text: string }>();
const emit = defineEmits<{ usePhrase: [phrase: string] }>();
type Suggestion = {
  clip_id: string;
  transcript: string;
  score: number;
  sharedTokens: number;
  tokenCount: number;
  kind: 'recorded_quote';
};
const suggestions = ref<Suggestion[]>();
const missing = ref<string[]>([]);
const busy = ref(false);
const error = ref('');
let controller: AbortController | undefined;
watch(
  () => [props.snapshot, props.steamid, props.text],
  () => {
    controller?.abort();
    busy.value = false;
    suggestions.value = undefined;
    error.value = '';
  },
);
onBeforeUnmount(() => controller?.abort());
async function find() {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  busy.value = true;
  error.value = '';
  try {
    const response = await fetch('/api/phrases/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: props.snapshot, steamid: props.steamid, text: props.text }),
      signal: current.signal,
    });
    const data = await response.json();
    if (current.signal.aborted || controller !== current) return;
    if (!response.ok) throw new Error(data.error ?? 'Could not find alternatives');
    suggestions.value = data.suggestions;
    missing.value = data.missing;
  } catch (e) {
    if (!current.signal.aborted) error.value = (e as Error).message;
  } finally {
    if (!current.signal.aborted) busy.value = false;
  }
}
</script>
<template>
  <section class="phrase-suggestions" aria-label="Recorded phrase alternatives" :aria-busy="busy">
    <h3>Try recorded wording</h3>
    <p class="hint">
      Find recorded transcript quotes that share your words. These are suggestions, and their
      meaning may differ. Only aligned words available for this speaker are included. Nothing is
      generated automatically.
    </p>
    <button type="button" :disabled="busy || !steamid || !snapshot || !text.trim()" @click="find">
      {{ busy ? 'Finding quotes…' : 'Find recorded alternatives' }}
    </button>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="suggestions"
      ><p v-if="missing.length" class="hint">
        Your wording contains unavailable words: {{ missing.join(', ') }}.
      </p>
      <p v-if="!suggestions.length" class="hint">
        No close recorded wording found in the bounded candidate search. Try a shorter phrase.
      </p>
      <ol class="quote-list">
        <li v-for="suggestion in suggestions" :key="suggestion.clip_id">
          <p class="quote-label">RECORDED TRANSCRIPT QUOTE · SUGGESTION</p>
          <blockquote>{{ suggestion.transcript }}</blockquote>
          <p class="hint">
            {{ suggestion.sharedTokens }} shared word occurrences ·
            {{ suggestion.tokenCount }} words
          </p>
          <button type="button" @click="emit('usePhrase', suggestion.transcript)">
            Use phrase
          </button>
        </li>
      </ol></template
    >
  </section>
</template>
<style scoped>
.phrase-suggestions {
  margin-top: 28px;
  border-top: 1px solid var(--line);
  padding-top: 24px;
}
.phrase-suggestions h3 {
  margin: 0 0 12px;
}
.quote-list {
  list-style: none;
  padding: 0;
  margin: 24px 0 0;
  display: grid;
  gap: 18px;
}
.quote-list li {
  padding: 20px;
  background: var(--surface-raised);
  border: 1px solid var(--line);
  border-radius: 10px;
  min-width: 0;
}
.quote-label {
  font-size: 0.7rem;
  letter-spacing: 0.08em;
  color: var(--accent);
  line-height: 1.7;
  margin: 0;
}
.quote-list blockquote {
  font-size: 1.05rem;
  line-height: 1.6;
  margin: 14px 0;
  overflow-wrap: anywhere;
}
.quote-list button {
  margin-top: 8px;
}
</style>
