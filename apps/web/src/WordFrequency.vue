<script setup lang="ts">
defineProps<{
  words: { token: string; count: number }[];
  label: string;
  action: string;
  selected?: string;
}>();
defineEmits<{ select: [token: string] }>();
</script>
<template>
  <ul class="word-frequency" :aria-label="label">
    <li v-for="word in words" :key="word.token">
      <button
        type="button"
        class="frequency-link"
        :aria-label="`${word.token}, ${word.count.toLocaleString()} ${word.count === 1 ? 'occurrence' : 'occurrences'}; ${action}`"
        :aria-pressed="selected === undefined ? undefined : selected === word.token"
        @click="$emit('select', word.token)"
      ><span class="frequency-token">{{ word.token }}</span><span class="frequency-count">x{{ word.count.toLocaleString() }}</span></button>
      <slot :word="word" />
    </li>
  </ul>
</template>
<style scoped>
.word-frequency {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 16px;
  list-style: none;
  padding: 0;
  margin: 12px 0;
  font-size: 0.95rem;
}
.word-frequency li {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
}
.frequency-link {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  padding: 5px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--accent);
  font: inherit;
  line-height: 1.5;
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}
.frequency-token { min-width: 0; overflow-wrap: anywhere; text-decoration: underline; text-underline-offset: 3px; }
.frequency-count { flex-shrink: 0; color: var(--muted); font-size: 0.85em; font-variant-numeric: tabular-nums; white-space: nowrap; }
.frequency-link:hover:not(:disabled) { background: transparent; color: var(--accent); }
.frequency-link:hover .frequency-token, .frequency-link[aria-pressed="true"] .frequency-token { font-weight: bold; text-decoration-thickness: 2px; }
.frequency-link:focus-visible { outline: 2px solid var(--focus, var(--accent)); outline-offset: 3px; }
</style>
