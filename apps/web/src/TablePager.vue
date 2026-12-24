<script setup lang="ts">
withDefaults(defineProps<{
  label: string;
  count: number;
  offset?: number;
  total?: number | null;
  previous?: boolean;
  next?: boolean;
  busy?: boolean;
  previousHref?: string;
  nextHref?: string;
  nextLabel?: string;
}>(), { nextLabel: 'Next page' });
const emit = defineEmits<{ previous: [event: MouseEvent]; next: [event: MouseEvent] }>();
</script>
<template>
  <nav class="table-pager" :aria-label="label">
    <a v-if="previousHref" :href="previousHref" @click="emit('previous', $event)">Previous page</a>
    <button v-else type="button" :disabled="busy || !previous" @click="emit('previous', $event)">Previous</button>
    <span :title="offset == null ? (total == null ? 'Entries on this page' : 'Entries on this page / total entries') : (total == null ? 'Entry range' : 'Entry range / total entries')"><template v-if="offset != null && count">{{ offset + 1 }}–{{ offset + count }}</template><template v-else>{{ count }}</template><template v-if="total != null"> / {{ total }}</template></span>
    <a v-if="nextHref" :href="nextHref" @click="emit('next', $event)">{{ nextLabel }}</a>
    <button v-else type="button" :disabled="busy || !next" @click="emit('next', $event)">{{ nextLabel }}</button>
  </nav>
</template>
<style scoped>
nav.table-pager { display: flex; align-items: center; justify-content: center; gap: .8rem; margin: .5rem 0; padding: 0; font-variant-numeric: tabular-nums; }
.table-pager button, .table-pager a { padding: .2rem .5rem; min-height: 28px; font-size: .875rem; }
</style>
