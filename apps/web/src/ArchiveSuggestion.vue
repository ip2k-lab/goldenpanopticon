<script setup lang="ts">
import { onBeforeUnmount, ref, useId, watch } from 'vue';
const props = defineProps<{kind:'speaker'|'steamId'|'demoId'|'map'; label:string; placeholder?:string}>();
const value = defineModel<string>({required:true});
const id = useId();
const options = ref<string[]>([]);
let timer: ReturnType<typeof setTimeout> | undefined;
let request: AbortController | undefined;
let generation = 0;
function cancel() { generation++; clearTimeout(timer); request?.abort(); request = undefined; }
function input() {
  cancel(); options.value = [];
  const q = value.value.trim();
  if (q.length < 2 || q.length > 100 || (props.kind === 'steamId' && !/^\d{2,17}$/.test(q))) return;
  const current = generation;
  timer = setTimeout(async () => {
    request = new AbortController();
    try {
      const response = await fetch('/api/search/suggest?' + new URLSearchParams({kind: props.kind, q}), {signal:request.signal});
      if (!response.ok) return;
      const data = await response.json();
      if (generation === current && Array.isArray(data.suggestions))
        options.value = data.suggestions.filter((item: unknown) => typeof item === 'string').slice(0, 8);
    } catch { /* Suggestions are optional; manual entry remains available. */ }
  }, 250);
}
watch(value, () => { cancel(); options.value = []; }, { flush: 'sync' });
onBeforeUnmount(cancel);
</script>
<template>
  <label>{{ label }}
    <input v-model="value" :list="id" :placeholder="placeholder" autocomplete="off"
      :inputmode="kind === 'steamId' ? 'numeric' : undefined"
      :pattern="kind === 'steamId' ? '[0-9]{17}' : undefined" @input="input" />
  </label>
  <datalist :id="id"><option v-for="option in options" :key="option" :value="option" /></datalist>
</template>
