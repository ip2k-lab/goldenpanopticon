<script setup lang="ts">
import { computed } from 'vue';
import { exactSeconds, wordKey, type TranscriptLine, type TranscriptWord } from './transcript-state';
import type { ScreenplayPageText } from './screenplay-pdf';
import PlayerNameLink from './PlayerNameLink.vue';
const props = defineProps<{
  fragment: ScreenplayPageText; line?: TranscriptLine; wordsByIndex: ReadonlyMap<number, TranscriptWord>; selected: ReadonlySet<string>;
  profileHref?: string; selectionMode: boolean; playbackMode?: boolean; apiBase: string; tabWordIndex?: number; html?: boolean;
}>();
const emit = defineEmits<{
  focusWord: [index: number];
  play: [word: TranscriptWord, event: MouseEvent];
  choose: [word: TranscriptWord, extend: boolean];
}>();
const pieces = computed(() => {
  const result: { text: string; word?: TranscriptWord }[] = [];
  let offset = 0;
  for (const range of props.fragment.words) {
    if (range.start > offset) result.push({ text: props.fragment.text.slice(offset, range.start) });
    result.push({ text: props.fragment.text.slice(range.start, range.end), word: props.wordsByIndex.get(range.wordIndex) });
    offset = range.end;
  }
  if (offset < props.fragment.text.length) result.push({ text: props.fragment.text.slice(offset) });
  return result;
});
function activate(word: TranscriptWord, event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  if (event.detail > 0 && !window.getSelection()?.isCollapsed) return;
  if ((props.selectionMode && event.detail > 0) || event.shiftKey || exactSeconds(word) === null)
    emit('choose', word, event.shiftKey);
  else emit('play', word, event);
}
function keydown(word: TranscriptWord, event: KeyboardEvent) {
  if (event.key === ' ' && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault(); emit('choose', word, event.shiftKey); return;
  }
  if (event.key === 'Enter' && exactSeconds(word) === null) {
    event.preventDefault(); emit('choose', word, event.shiftKey); return;
  }
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const current = event.currentTarget as Element;
  const items = Array.from(current.closest('[data-screenplay-root]')!.querySelectorAll<HTMLElement | SVGElement>(`[data-clip-id="${CSS.escape(props.line!.clip_id)}"] [data-word-key]`));
  const index = items.indexOf(current as HTMLElement | SVGElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)));
  event.preventDefault(); items[next]?.focus();
}
</script>
<template>
  <component :is="html ? 'span' : 'text'" :x="fragment.x" :y="fragment.y + (fragment.baseline === 'top' ? fragment.fontSize : 0)" :font-size="fragment.fontSize"
    :text-anchor="fragment.align === 'left' ? 'start' : fragment.align === 'right' ? 'end' : 'middle'"
    dominant-baseline="alphabetic"
    xml:space="preserve"><PlayerNameLink v-if="profileHref || (line && fragment.part === 'speaker')" :name="fragment.text.trim()" :href="profileHref" :line="line" :svg="!html" :tab-index="playbackMode ? -1 : 0"><component :is="html ? 'span' : 'tspan'">{{ fragment.text }}</component></PlayerNameLink><component :is="html ? 'span' : 'tspan'" v-else-if="playbackMode">{{ fragment.text }}</component><template v-else><template v-for="(piece, index) in pieces" :key="index"><a v-if="piece.word && line"
      :href="exactSeconds(piece.word) !== null ? apiBase + line.audio_url + '#t=' + exactSeconds(piece.word) : undefined"
      :role="exactSeconds(piece.word) === null ? 'button' : undefined" :tabindex="tabWordIndex === piece.word.word_index ? 0 : -1" draggable="false"
      :data-word-key="wordKey(line.clip_id, piece.word.word_index)"
      :class="{ 'is-selected': selected.has(wordKey(line.clip_id, piece.word.word_index)) }"
      :aria-label="piece.text + (piece.text !== piece.word.text ? '; continued word fragment' : '') + (selected.has(wordKey(line.clip_id, piece.word.word_index)) ? '; selected' : '') + (exactSeconds(piece.word) === null ? '; timing unavailable; select word' : '; Enter plays; Space selects')"
      :aria-pressed="exactSeconds(piece.word) === null ? selected.has(wordKey(line.clip_id, piece.word.word_index)) : undefined"
      @focus="emit('focusWord', piece.word.word_index)" @click="activate(piece.word, $event)" @keydown="keydown(piece.word, $event)"
      ><component :is="html ? 'span' : 'tspan'">{{ piece.text }}</component></a><component :is="html ? 'span' : 'tspan'" v-else>{{ piece.text }}</component></template></template></component>
</template>
<style scoped>
a { cursor: pointer; fill: inherit; color: inherit; text-decoration: none; }
a:focus-visible { outline: 1px solid #963c22; text-decoration: underline; }
a.is-selected { fill: #8a1c00; color: #8a1c00; text-decoration: underline; text-decoration-thickness: 2px; }
</style>
