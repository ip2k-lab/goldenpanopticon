<script setup lang="ts">
import { VueDatePicker } from '@vuepic/vue-datepicker';
import '@vuepic/vue-datepicker/dist/main.css';
import { localDateBoundary } from './local-time';

defineProps<{ id: string; label: string; minimum?: string; maximum?: string }>();
const day = defineModel<string>({ required: true });
const format = 'yyyy-MM-dd';
</script>

<template>
  <VueDatePicker
    class="session-date-input"
    :model-value="day || null"
    @update:model-value="day = $event || ''"
    :model-type="format"
    :formats="{ input: format }"
    :text-input="{ format, applyOnBlur: true }"
    :time-config="{ enableTimePicker: false }"
    :min-date="minimum ? new Date(localDateBoundary(minimum)) : undefined"
    :max-date="maximum ? new Date(localDateBoundary(maximum)) : undefined"
    :aria-labels="{ input: label }"
    :input-attrs="{ id, hideInputIcon: true, autocomplete: 'off' }"
    placeholder="YYYY-MM-DD"
    auto-apply
    teleport
  />
</template>

<style scoped>
.session-date-input { width: 100%; min-width: 0; }
.session-date-input :deep(.dp--input) {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: 2rem;
  margin: 0;
  padding: .15rem 1.15rem .15rem .4rem;
  font: inherit;
  font-size: .875rem;
  color: inherit;
  background: #fffaf0;
  border: 1px solid #95836a;
}
.session-date-input :deep(.dp--clear-btn) { padding-inline: .15rem; }
</style>
