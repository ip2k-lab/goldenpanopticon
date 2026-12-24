<script setup lang="ts">
import {computed} from 'vue';
const props = defineProps<{label:string}>();
const value = defineModel<string>({required:true});
const parts = computed(() => /^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(value.value));
const minutes = computed(() => parts.value?.[1] ?? '');
const seconds = computed(() => parts.value ? parts.value[2] + (parts.value[3] ? '.' + parts.value[3] : '') : '');
function change(part:'minutes'|'seconds', event:Event) {
  const input = (event.target as HTMLInputElement).value;
  const m = part === 'minutes' ? input : minutes.value;
  const s = part === 'seconds' ? input : seconds.value;
  if (!m && !s) { value.value = ''; return; }
  if ((m && !/^\d+$/.test(m)) || (s && !/^(?:[0-5]?\d)(?:\.\d{0,3})?$/.test(s))) return;
  const [whole, fraction] = (s || '0').split('.');
  value.value = (m || '0') + ':' + whole.padStart(2,'0') + (fraction ? '.' + fraction : '');
}
</script>
<template>
  <fieldset class="round-time-input">
    <legend>{{ props.label }}</legend>
    <div><label>Minutes<input type="number" min="0" step="1" inputmode="numeric" :value="minutes" @change="change('minutes', $event)" /></label>
    <span aria-hidden="true">:</span>
    <label>Seconds<input type="number" min="0" max="59.999" step="0.001" inputmode="decimal" :value="seconds" @change="change('seconds', $event)" /></label><button type="button" :aria-label="`Clear ${label}`" @click="value = ''">Clear</button></div>
  </fieldset>
</template>
<style scoped>
.round-time-input { border: 0; margin: 0; padding: 0; min-width: 0; }
.round-time-input legend { padding: 0; }
.round-time-input div { display:flex; align-items:end; gap:.35rem; }
.round-time-input label { flex:1; min-width:0; font-size:.75rem; }
.round-time-input input { width:100%; min-width:0; box-sizing:border-box; }
.round-time-input button { align-self:end; padding:.4rem .65rem; }
.round-time-input span { padding-bottom:.4rem; }
</style>
