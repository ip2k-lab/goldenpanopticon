<script setup lang="ts">
import { computed, ref } from "vue";
import { exactSeconds, wordKey } from "./transcript-state";
import type { TranscriptLine, TranscriptWord } from "./transcript-state";
const props = withDefaults(
  defineProps<{
    line: TranscriptLine;
    apiBase?: string;
    selected?: ReadonlySet<string>;
    selectionMode?: boolean;
    highlightedIndex?: number;
    selectable?: boolean;
  }>(),
  { apiBase: "", selectionMode: false, selectable: true },
);
const emit = defineEmits<{
  play: [word: TranscriptWord, event: MouseEvent];
  choose: [word: TranscriptWord, extend: boolean];
}>();
// One word participates in Tab order per line. Focus movement never selects.
const focusedWord = ref<number>();
const entryWord = computed(() => {
  const available = props.line.words.filter(word => props.selectable || exactSeconds(word) !== null);
  return available.find(word => word.word_index === focusedWord.value)?.word_index ?? available[0]?.word_index;
});
function focusWord(word: TranscriptWord, event: FocusEvent) {
  focusedWord.value = word.word_index;
  (event.currentTarget as HTMLElement).scrollIntoView({ block: "nearest", inline: "nearest" });
}
function moveFocus(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return false;
  const current = event.currentTarget as HTMLElement;
  const items = Array.from(current.parentElement!.querySelectorAll<HTMLElement>("a[data-word-key], button[data-word-key]"));
  const index = items.indexOf(current);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
    : Math.max(0, Math.min(items.length - 1, index + (event.key === "ArrowLeft" ? -1 : 1)));
  event.preventDefault();
  items[next]?.focus();
  return true;
}
function activate(word: TranscriptWord, event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (event.detail > 0 && !window.getSelection()?.isCollapsed) return;
  if ((props.selectionMode && event.detail > 0) || event.shiftKey || exactSeconds(word) === null)
    emit("choose", word, event.shiftKey);
  else if (exactSeconds(word) !== null) emit("play", word, event);
}
function keydown(word: TranscriptWord, event: KeyboardEvent) {
  if (moveFocus(event)) return;
  if (!props.selectable || event.key !== " ") return;
  event.preventDefault();
  emit("choose", word, event.shiftKey);
}
</script>
<template>
  <span class="transcript-words" role="group" aria-label="Spoken line; Left and Right move between words; Home and End move to line boundaries">
    <template v-for="word in line.words" :key="word.word_index"
      ><a
        v-if="exactSeconds(word) !== null"
        draggable="false"
        :href="apiBase + line.audio_url + '#t=' + exactSeconds(word)"
        :data-word-key="wordKey(line.clip_id, word.word_index)"
        :tabindex="entryWord === word.word_index ? 0 : -1"
        @focus="focusWord(word, $event)"
        :class="{
          'is-selected': selected?.has(wordKey(line.clip_id, word.word_index)),
          'is-occurrence': word.word_index === highlightedIndex,
        }"
        :aria-label="
          word.text +
          (!selectable
            ? '; Enter plays'
            : selected?.has(wordKey(line.clip_id, word.word_index))
              ? ', selected; Enter plays, Space deselects'
              : '; Enter plays, Space selects')
        "
        @click="activate(word, $event)"
        @keydown="keydown(word, $event)"
        >{{ word.text }}</a
      ><span
        v-else-if="!selectable"
        class="transcript-untimed"
        :class="{ 'is-occurrence': word.word_index === highlightedIndex }"
        >{{ word.text }}</span
      ><button
        v-else
        type="button"
        class="transcript-untimed"
        :data-word-key="wordKey(line.clip_id, word.word_index)"
        :tabindex="entryWord === word.word_index ? 0 : -1"
        @focus="focusWord(word, $event)"
        :class="{
          'is-selected': selected?.has(wordKey(line.clip_id, word.word_index)),
          'is-occurrence': word.word_index === highlightedIndex,
        }"
        :aria-pressed="
          selected?.has(wordKey(line.clip_id, word.word_index)) ?? false
        "
        :aria-label="word.text + ', word timing unavailable; select word'"
        @click="activate(word, $event)"
        @keydown="keydown(word, $event)"
      >
        {{ word.text }}</button
      >{{ " " }}</template
    ><template v-if="!line.words.length">{{ line.transcript }}</template>
  </span>
</template>
