<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId } from "vue";
import ScreenplayContents from "./ScreenplayContents.vue";
import type { ScreenplayContentsItem } from "./screenplay-pdf";
/** Toolbar menu of one map's rounds and captures. A book with several maps keeps
 * its Contents box instead, and a book without stops has no menu. `reserve` holds
 * the button's place only until the stops are known, so the button arrives without moving
 * anything and a book without it has no hole. */
const props = defineProps<{
  reader?: { bookContents: ScreenplayContentsItem[]; current: number; chosenStop?: ScreenplayContentsItem; gotoStop: (item: ScreenplayContentsItem) => void } | null;
  /** The book's contents as soon as its first page arrives, before that page is laid out. */
  contents?: ScreenplayContentsItem[];
  /** With the demo viewer open: the demo's place in the contents. */
  at?: number;
  reserve?: boolean;
}>();
const items = computed(() => props.contents ?? props.reader?.bookContents ?? []);
const shown = computed(() => items.value.filter(item => item.kind === 'map').length === 1 && items.value.some(item => item.kind !== 'map'));
const id = useId();
const button = ref<HTMLButtonElement>(), menu = ref<HTMLElement>();
const rendered = ref(false);
const place = ref<Record<string, string>>({});
const edge = 12, gap = 4, widest = 352;
/** Keep the menu whole inside the window, on the side of the button with more room. */
function position() {
  const box = button.value?.getBoundingClientRect();
  if (!box) return;
  const width = Math.min(widest, document.documentElement.clientWidth - 2 * edge);
  const below = innerHeight - box.bottom - gap - edge, above = box.top - gap - edge;
  const down = below >= 280 || below >= above;
  place.value = {
    width: width + 'px',
    left: Math.max(edge, Math.min(box.left, document.documentElement.clientWidth - edge - width)) + 'px',
    maxHeight: Math.min(480, down ? below : above) + 'px',
    ...(down ? { top: box.bottom + gap + 'px', bottom: 'auto' } : { top: 'auto', bottom: innerHeight - box.top + gap + 'px' }),
  };
}
function moved() {
  const box = button.value?.getBoundingClientRect();
  if (!box || box.bottom < 0 || box.top > innerHeight) menu.value?.hidePopover(); else position();
}
/** A click into the viewer's frame reaches this page only as a loss of focus to that frame. */
function blurred() { setTimeout(() => { if (document.activeElement instanceof HTMLIFrameElement) menu.value?.hidePopover(); }); }
const watched = { scroll: moved, resize: moved, blur: blurred };
function watchWindow() { for (const [type, run] of Object.entries(watched)) addEventListener(type, run, type === 'scroll'); }
function unwatchWindow() { for (const [type, run] of Object.entries(watched)) removeEventListener(type, run, type === 'scroll'); }
// `beforetoggle` renders and places the list before the menu's first frame; `toggle` runs once it is
// visible (focus) or gone (the list is dropped only after the browser returned focus to the button).
function beforeToggle(event: Event) {
  if ((event as ToggleEvent).newState !== 'open') return;
  rendered.value = true; position(); watchWindow();
}
async function toggled(event: Event) {
  if ((event as ToggleEvent).newState !== 'open') { unwatchWindow(); rendered.value = false; return; }
  await nextTick();
  (menu.value?.querySelector<HTMLElement>('[aria-current="location"]') ?? stops()[0])?.focus();
}
onBeforeUnmount(unwatchWindow);
function stops() { return Array.from(menu.value?.querySelectorAll<HTMLElement>('button') ?? []); }
let tabbed = false;
function move(event: KeyboardEvent) {
  tabbed = event.key === 'Tab';
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const all = stops(), at = all.indexOf(document.activeElement as HTMLElement);
  const next = { ArrowDown: at + 1, ArrowUp: at < 0 ? 0 : at - 1, Home: 0, End: all.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  all[Math.max(0, Math.min(all.length - 1, next))]?.focus();
}
/** Tabbing out closes the menu. Only Tab: Safari does not focus a pressed button, so pressing a stop also moves the
 * focus out, and closing then would lose the click. A press outside the menu closes it by itself (popover). */
function left(event: FocusEvent) {
  const to = event.relatedTarget, byTab = tabbed;
  tabbed = false;
  if (byTab && to instanceof Node && !menu.value?.contains(to) && to !== button.value) menu.value?.hidePopover();
}
function choose(item: ScreenplayContentsItem) {
  menu.value?.hidePopover(); // First: it returns focus to the button, and the reader then moves it to the stop.
  props.reader?.gotoStop(item);
}
</script>
<template>
  <div v-if="shown || reserve" class="stops-menu">
    <template v-if="shown">
      <button ref="button" type="button" class="stops-button" :popovertarget="id" aria-label="Rounds and captures" title="Rounds and captures">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 21V3.5M6 4.5c4-2 7.5 2 13 0v9.5c-5.5 2-9-2-13 0" /></svg>
      </button>
      <div :id="id" ref="menu" popover class="stops-popover" :style="place" data-contents-scroller @beforetoggle="beforeToggle" @toggle="toggled" @keydown="move" @focusout="left">
        <ScreenplayContents v-if="rendered" stops-only :items="items" :page="reader?.current ?? 1" :at="at" :chosen="reader?.chosenStop" time-zone="UTC" @go="choose" />
      </div>
    </template>
  </div>
</template>
<style scoped>
.stops-menu { flex: none; width: 44px; height: 44px; }
.stops-button { position: relative; display: grid; place-items: center; box-sizing: border-box; width: 100%; height: 100%; min-height: 0; margin: 0; padding: 0; color: var(--ink, #24211b); background: transparent; border: 1px solid transparent; }
.stops-button:hover:not(:disabled), .stops-menu:has(.stops-popover:popover-open) .stops-button { color: var(--ink, #24211b); background: color-mix(in srgb, var(--gold) 40%, transparent); }
.stops-button:focus-visible { outline: 2px solid #9e3428; outline-offset: 2px; }
.stops-button svg { width: 26px; height: 26px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.stops-popover { position: fixed; inset: auto; box-sizing: border-box; margin: 0; padding: .35rem; overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--line); background: var(--surface-raised); color: var(--ink); box-shadow: 0 6px 24px rgb(0 0 0 / .22); }
@media (max-width: 600px) {
  /* As narrow as its neighbours, in a column 2px wider. The touch target is 44px across, from help's edge to the row's end. */
  .stops-menu { width: 30px; }
  .stops-button { width: 28px; margin-left: 2px; }
  .stops-button svg { width: 22px; height: 22px; }
  .stops-button::after { content: ''; position: absolute; inset: -1px -13px -1px -5px; } /* From inside the button's 1px border. */
}
@media print { .stops-menu { display: none; } }
</style>
