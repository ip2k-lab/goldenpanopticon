<script setup lang="ts">
import { computed } from 'vue';
import { archiveDayBounds } from './local-time';
import LocalTime from './LocalTime.vue';
const props = defineProps<{ day: string }>();
const bounds = computed(() => archiveDayBounds(props.day));
</script>
<template>
  <span v-if="bounds"><LocalTime :value="bounds.start" /> – <LocalTime :value="bounds.end" /> (end exclusive)</span>
  <span v-else>Archive interval unknown</span>
</template>
