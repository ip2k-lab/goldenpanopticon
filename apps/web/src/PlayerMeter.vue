<script setup lang="ts">
import { computed } from 'vue';
import { meterBars, meterLevel } from './player-meter';
// value: typical players on at once. scale: the largest value in the archive.
const props = defineProps<{ value: number | null | undefined; scale: number | null | undefined }>();
const bars = computed(() => meterBars(props.value, props.scale));
const level = computed(() => meterLevel(bars.value));
const label = computed(() => bars.value === null ? '' : `${bars.value} of 5 bars, about ${props.value} playing at once`);
</script>
<template>
  <span v-if="bars !== null" class="player-meter" :class="'player-meter-' + level" role="img" :aria-label="label">
    <span v-for="n in 5" :key="n" class="player-meter-bar" :class="{ on: n <= bars }" :style="{ height: (n * 20) + '%' }"></span>
  </span>
</template>
<style scoped>
.player-meter {
  display: inline-flex;
  flex: none;
  align-items: flex-end;
  gap: 2px;
  height: 0.95rem;
  vertical-align: middle;
}
.player-meter-bar {
  box-sizing: border-box;
  width: 4px;
  min-height: 3px;
  border: 1px solid var(--line-strong);
  border-radius: 1px;
}
.player-meter-bar.on { border-color: var(--meter); background: var(--meter); }
.player-meter-low { --meter: var(--signal-low); }
.player-meter-mid { --meter: var(--signal-mid); }
.player-meter-high { --meter: var(--signal-high); }
</style>
