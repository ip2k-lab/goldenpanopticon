<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ScreenplayContentsItem } from "./screenplay-pdf";
import { sessionClock } from "./screenplay-credits";
/** Table of contents for one screenplay or actor-sides book. Maps head groups;
 * rounds and captures nest under the map they happen on. Only the current group
 * and groups the reader opens render their stops, so the DOM stays bounded.
 * `stopsOnly` is the toolbar menu's flat list: rounds and captures, no map rows. */
const props = defineProps<{ items: readonly ScreenplayContentsItem[]; page: number; timeZone: string; at?: number; chosen?: ScreenplayContentsItem; stopsOnly?: boolean }>();
const emit = defineEmits<{ go: [item: ScreenplayContentsItem] }>();
type Group = { key: number; map?: ScreenplayContentsItem; stops: ScreenplayContentsItem[]; first: number; last: number };
const groups = computed(() => {
  const result: Group[] = [];
  props.items.forEach((item, index) => {
    if (item.kind === 'map' || !result.length) result.push({ key: index, map: item.kind === 'map' ? item : undefined, stops: [], first: index, last: index });
    const group = result[result.length - 1];
    if (item.kind !== 'map') group.stops.push(item);
    group.last = index;
  });
  return result;
});
/** The reader's place: `at`, the demo's own, while the viewer is open. Otherwise the
 * chosen stop while its sheet is open, else the last stop that starts at or before
 * the visible sheet (items are in sheet order). */
const currentIndex = computed(() => {
  if (props.at !== undefined) return props.at;
  const chosen = props.chosen ? props.items.indexOf(props.chosen) : -1;
  if (chosen >= 0 && props.items[chosen].pageNumber === props.page) return chosen;
  let low = 0, high = props.items.length - 1, found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (props.items[middle].pageNumber <= props.page) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  return found;
});
const currentGroup = computed(() => groups.value.find(group => currentIndex.value >= group.first && currentIndex.value <= group.last)?.key);
const opened = ref(new Set<number>());
function expanded(group: Group) { return group.key === currentGroup.value || opened.value.has(group.key); }
function toggle(group: Group) {
  const next = new Set(opened.value);
  if (next.has(group.key)) next.delete(group.key); else next.add(group.key);
  opened.value = next;
}
const list = ref<HTMLElement>();
// Keep the current stop visible inside the list without scrolling the page. The menu
// only opens there: a playing demo must not move the list under the reader's hand.
watch(currentIndex, async (_, before) => {
  if (props.stopsOnly && before !== undefined) return;
  await nextTick();
  const scroller = list.value?.closest<HTMLElement>('[data-contents-scroller]');
  const target = list.value?.querySelector<HTMLElement>('[aria-current="location"]');
  if (!scroller || !target) return;
  const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  if (top < scroller.scrollTop || top + target.offsetHeight > scroller.scrollTop + scroller.clientHeight)
    scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
}, { immediate: true, flush: 'post' });
</script>
<template>
  <nav :aria-label="stopsOnly ? 'Rounds and captures' : 'Contents'" class="screenplay-contents" :class="{ 'stops-only': stopsOnly }">
    <ol ref="list" class="contents-groups">
      <li v-for="group in groups" :key="group.key" class="contents-group" :class="{ current: group.key === currentGroup }">
        <div v-if="group.map && !stopsOnly" class="contents-map-row">
          <button type="button" class="contents-stop contents-map" :aria-current="items[currentIndex] === group.map ? 'location' : undefined" @click="emit('go', group.map!)">
            <span class="contents-text">
              <span class="contents-label">{{ group.map.label }}</span>
              <span class="contents-date">{{ sessionClock(group.map.recordedAt, timeZone) }}</span>
            </span>
            <span class="contents-page"><span class="sr-only">page </span>{{ group.map.pageNumber }}</span>
          </button>
          <button v-if="group.stops.length && group.key !== currentGroup" type="button" class="contents-toggle" :aria-expanded="expanded(group)"
            :aria-label="(expanded(group) ? 'Hide ' : 'Show ') + group.stops.length + ' stops on ' + group.map.label" @click="toggle(group)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="expanded(group) ? 'm6 9 6 6 6-6' : 'm9 6 6 6-6 6'" /></svg>
          </button>
        </div>
        <ol v-if="group.stops.length && (expanded(group) || !group.map || stopsOnly)" class="contents-stops">
          <li v-for="(stop, index) in group.stops" :key="index">
            <button type="button" class="contents-stop" :class="'contents-' + stop.kind" :aria-current="items[currentIndex] === stop ? 'location' : undefined" @click="emit('go', stop)">
              <span class="contents-label">{{ stop.label }}</span>
              <span class="contents-page"><span class="sr-only">page </span>{{ stop.pageNumber }}</span>
            </button>
          </li>
        </ol>
      </li>
    </ol>
  </nav>
</template>
<style scoped>
.screenplay-contents { display: block; margin: 0; font-family: var(--font-body); font-size: .9rem; line-height: 1.3; color: var(--ink); }
.contents-groups, .contents-stops { list-style: none; margin: 0; padding: 0; }
.contents-group + .contents-group { margin-top: .35rem; padding-top: .35rem; border-top: 1px solid color-mix(in srgb, var(--line) 55%, transparent); }
.contents-map-row { display: flex; align-items: stretch; gap: .25rem; }
.contents-stops { margin: .2rem 0 .1rem .75rem; padding-left: .5rem; border-left: 2px solid color-mix(in srgb, var(--line) 70%, transparent); }
.contents-stop { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline; column-gap: .75rem; flex: 1 1 auto;
  width: 100%; min-height: 2.25rem; margin: 0; padding: .3rem .5rem; border: 0; border-radius: 3px; background: transparent; color: inherit; box-shadow: none; font-weight: 400;
  font: inherit; text-align: left; cursor: pointer; }
.stops-only .contents-stops { margin: 0; padding: 0; border: 0; }
.stops-only .contents-stop { align-items: center; min-height: 44px; }
.contents-stop:hover { background: color-mix(in srgb, var(--gold) 22%, transparent); color: var(--ink); }
.contents-stop[aria-current] { background: color-mix(in srgb, var(--gold) 45%, transparent); box-shadow: inset 3px 0 0 var(--accent); }
.contents-stop:focus-visible, .contents-toggle:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
.contents-text { display: flex; flex-direction: column; gap: .15rem; min-width: 0; }
.contents-label { min-width: 0; overflow-wrap: anywhere; }
.contents-map .contents-label { font-weight: 700; letter-spacing: .02em; }
.contents-date { color: var(--muted); font-family: var(--font-script); font-size: .78rem; font-variant-numeric: tabular-nums; }
.contents-page { padding-left: .25rem; color: var(--muted); font-size: .8rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.contents-toggle { display: grid; place-items: center; flex: 0 0 2rem; width: 2rem; min-height: 2.25rem; margin: 0; padding: 0; border: 0; border-radius: 3px;
  background: transparent; color: var(--muted); box-shadow: none; cursor: pointer; }
.contents-toggle:hover { background: color-mix(in srgb, var(--gold) 22%, transparent); color: var(--ink); }
.contents-toggle svg { width: 1rem; height: 1rem; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
</style>
