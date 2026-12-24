<script setup lang="ts">
import { ref } from 'vue';
import { siteMuted, syncNativeMute } from './site-audio';

const emit = defineEmits<{ play: [event: Event] }>();
const audio = ref<HTMLAudioElement>();
const source = ref('');
const label = ref('');
const playing = ref(false);
const failed = ref(false);

function clear() {
  source.value = '';
  playing.value = false;
  failed.value = false;
  const element = audio.value;
  if (element) {
    element.pause();
    element.removeAttribute('src');
    element.load();
  }
}
function play(url: string, speaker: string, seconds?: number) {
  const element = audio.value;
  if (!element) return;
  if (source.value === url && seconds === undefined && !element.paused) {
    element.pause();
    return;
  }
  failed.value = false;
  label.value = speaker;
  if (source.value !== url) {
    source.value = url;
    element.src = url;
  }
  if (seconds !== undefined) element.currentTime = seconds;
  void element.play().catch((error: Error) => {
    if (source.value === url && error.name !== 'AbortError') failed.value = true;
  });
}
defineExpose({ clear, play, source, playing });
</script>
<template>
  <div v-show="source" class="line-player">
    <slot name="before-label" />
    <slot name="label" :label="label"><span>{{ label }}</span></slot>
    <audio
      ref="audio"
      :muted="siteMuted"
      @volumechange="syncNativeMute"
      controls
      preload="none"
      :aria-label="'Full clip by ' + label"
      @play="
        playing = true;
        emit('play', $event);
      "
      @pause="playing = false"
      @ended="playing = false"
    ></audio>
    <button type="button" aria-label="Close audio player" @click="clear">Close</button>
    <span v-if="failed" role="alert">Could not play this clip.</span>
  </div>
</template>
