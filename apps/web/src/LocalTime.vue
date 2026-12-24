<script setup lang="ts">
import { localTimestamp, localTimestampTitle, utcInstant } from './local-time';
defineProps<{ value?: string | null }>();
</script>
<template>
  <time v-if="utcInstant(value)" :datetime="utcInstant(value)" :title="localTimestampTitle(value)" :aria-label="localTimestampTitle(value)">{{ localTimestamp(value) }}</time>
  <span v-else>Recording time unknown</span>
</template>
