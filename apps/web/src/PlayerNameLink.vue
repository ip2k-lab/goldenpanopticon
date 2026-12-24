<script setup lang="ts">
// A player's name on the transcript page. The behaviour table is in player-name-clicks.ts. Opening or
// closing the viewer changes only this element's attributes: the element, its focus and the paper stay.
import { computed } from 'vue';
import { activateName, nameKind, nameSemantics, useNameClicks, type NameTarget } from './player-name-clicks';
import type { TranscriptLine } from './transcript-state';
const props = defineProps<{ name: string; href?: string; line?: TranscriptLine; details?: boolean; svg?: boolean; tabIndex?: number }>();
const clicks = useNameClicks();
const target = computed<NameTarget>(() => ({ kind: nameKind(props), name: props.name, href: props.href, line: props.line }));
const semantics = computed(() => nameSemantics(target.value, !!clicks?.open.value, clicks?.timed));
// With no profile there is no link: focusable only while it is a control.
const tabindex = computed(() => props.href ? props.tabIndex : semantics.value.role ? props.tabIndex ?? 0 : undefined);
// A press on a link, unlike one on plain text, leaves a selection made elsewhere in place. Only a selection
// made by this press counts, so the first click after selecting text still works.
const selection = () => { const s = window.getSelection(); return [s?.anchorNode, s?.anchorOffset, s?.focusNode, s?.focusOffset]; };
let pressed: ReturnType<typeof selection> | undefined;
function activate(event: MouseEvent | KeyboardEvent) {
  const selecting = window.getSelection()?.isCollapsed === false && !selection().every((part, i) => part === pressed?.[i]);
  activateName(target.value, event, clicks, selecting);
}
</script>
<template>
  <component :is="href ? 'a' : svg ? 'tspan' : 'span'" :href="href" :tabindex="tabindex" :target="href ? '_blank' : undefined" :rel="href ? 'noopener' : undefined"
    data-player-name :role="semantics.role" :aria-label="semantics.label" @pointerdown="pressed = selection()" @click="activate" @keydown="activate"><slot /></component>
</template>
<style scoped>
[role="button"] { cursor: pointer; }
[role="button"]:focus-visible { outline: 1px solid #963c22; text-decoration: underline; }
</style>
