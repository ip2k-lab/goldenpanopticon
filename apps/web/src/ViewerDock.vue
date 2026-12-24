<script setup lang="ts">
// The demo viewer: a same-origin iframe of /watch/?embed=1&demo=<id> with the screenplay player's controls (item-3
// design 6.1). Messages go out with targetOrigin = this page's origin and come in only from this
// iframe's current window on this origin; anything else is reported as a bad message. The iframe is keyed on the
// controller's mount count, so Retry gives a new document in the same panel. Where the panel is belongs to
// ReaderSpread.vue; this component draws it there and has the layout buttons.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import PlaybackTransport from './PlaybackTransport.vue';
import { siteMix, siteMuted } from './site-audio';
import { watchEmbedUrl, type Command, type Phase } from './sync-controller';
import type { Layout, PageLayout, Placement } from './viewer-layout';
import type { ViewerTransportState } from './viewer-transport';

const props = defineProps<{ demo: string; mount: number; phase: Phase; following: boolean; transport: ViewerTransportState;
  balance: boolean; placement: Placement; page: PageLayout; wide: boolean }>();
const emit = defineEmits<{ choose: [layout: Layout]; escape: [event: KeyboardEvent]; message: [data: unknown]; bad: []; first: []; rewind: []; toggle: []; stop: []; unfollow: []; retry: []; close: [] }>();
const frame = ref<HTMLIFrameElement>();
// Fixed for one mount: another demo goes through a `load` message, not a new URL.
const src = ref(watchEmbedUrl(props.demo));
watch(() => props.mount, () => { src.value = watchEmbedUrl(props.demo); });

function onMessage(event: MessageEvent) {
  const viewer = frame.value?.contentWindow;
  if (!viewer || event.source !== viewer || event.origin !== window.location.origin) { emit('bad'); return; }
  emit('message', event.data);
}
function post(msg: Command) { frame.value?.contentWindow?.postMessage(msg, window.location.origin); }
/** A key pressed in the viewer never reaches this page. Its window is new with each document. */
function loaded() {
  try { frame.value?.contentWindow?.addEventListener('keydown', event => emit('escape', event)); } catch { /* An error page has no access. */ }
}
const panel = ref<HTMLElement>(), controls = ref<HTMLElement>();
/** Focus the first control (Retry removes the button that had it). */
function focusControls() { controls.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus(); }

const layouts = computed(() => [
  { layout: 'beside' as const, name: props.wide ? 'Side by side' : 'Above the page', icon: props.wide ? 'M3 5h18v14H3zM12 5v14' : 'M3 5h18v14H3zM3 13h18' },
  { layout: 'theater' as const, name: 'Theater mode', icon: 'M2 7h20v10H2z' },
  { layout: 'full' as const, name: 'Full screen', icon: 'M8 4H4v4M16 4h4v4M8 20H4v-4M16 20h4v-4' },
]);
const current = computed<Layout>(() => props.placement === 'full' ? 'full' : props.page);
const balances = ['Game only', 'Mostly game', 'More game', 'Equal', 'More voice', 'Mostly voice', 'Voice only'];

// On narrow screens the strip sticks just below the site header when that header is sticky too.
const stickyTop = ref(0);
let sizes: ResizeObserver | undefined;
function measure() {
  const header = document.querySelector<HTMLElement>('main > .site-header');
  stickyTop.value = header && getComputedStyle(header).position === 'sticky' ? Math.ceil(header.getBoundingClientRect().height) : 0;
}
defineExpose({ post, focusControls, element: () => panel.value, box: () => panel.value?.getBoundingClientRect(), headerHeight: () => stickyTop.value });
onMounted(() => {
  window.addEventListener('message', onMessage);
  window.addEventListener('resize', measure);
  const header = document.querySelector('main > .site-header');
  if (header && typeof ResizeObserver === 'function') { sizes = new ResizeObserver(measure); sizes.observe(header); }
  measure();
});
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage);
  window.removeEventListener('resize', measure);
  sizes?.disconnect();
});
</script>
<template>
  <aside ref="panel" class="viewer-dock" :class="'is-' + placement" aria-label="Viewer controls" :style="{ '--viewer-dock-top': stickyTop + 'px' }">
    <div class="viewer-dock-bar">
      <div class="viewer-dock-layouts" role="group" aria-label="Viewer layout">
        <button v-for="item in layouts" :key="item.layout" type="button" :aria-label="item.name" :title="item.name" :aria-pressed="current === item.layout" @click="emit('choose', item.layout)">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path :d="item.icon" /></svg>
        </button>
      </div>
      <button type="button" class="viewer-dock-close" aria-label="Close demo viewer" title="Close" @click="emit('close')">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>
    </div>
    <iframe :key="mount" ref="frame" class="viewer-dock-frame" :src="src" title="Demo viewer" allow="autoplay" @load="loaded"></iframe>
    <div ref="controls" class="viewer-dock-controls">
      <button v-if="phase === 'FAIL'" type="button" class="viewer-dock-text" @click="emit('retry')">Retry</button>
      <template v-else>
        <PlaybackTransport embedded :state="{ status: transport.status, muted: siteMuted, message: '' }" :unavailable="transport.unavailable"
          @first="emit('first')" @rewind="emit('rewind')" @toggle="emit('toggle')" @stop="emit('stop')" @mute="siteMuted = !siteMuted" />
        <button type="button" class="viewer-dock-text viewer-dock-unfollow" aria-label="Unfollow" title="Unfollow" :disabled="!following" @click="emit('unfollow')">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM3 20a7 7 0 0 1 13-3.6M16 10l5 5m0-5-5 5" /></svg><span>Unfollow</span>
        </button>
        <div v-if="balance" class="viewer-dock-balance" title="Left: more game sound. Right: more voice.">
          <button type="button" aria-label="Game only" @click="siteMix = -3"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 7h10a5 5 0 0 1 5 5l-1 5a2.5 2.5 0 0 1-4.5 1L15 16H9l-1.5 2A2.5 2.5 0 0 1 3 17l-1-5a5 5 0 0 1 5-5ZM8 9.5v4M6 11.5h4M15 10.5h.01M17.5 12.5h.01" /></svg></button>
          <input v-model.number="siteMix" type="range" min="-3" max="3" step="1" aria-label="Game and voice balance" :aria-valuetext="balances[siteMix + 3]" />
          <button type="button" aria-label="Voice only" @click="siteMix = 3"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3" /></svg></button>
        </div>
      </template>
    </div>
  </aside>
</template>
<style scoped>
.viewer-dock {
  container-type: inline-size;
  position: relative; z-index: 30; display: grid; grid-template-columns: minmax(0, 1fr);
  border: 1px solid var(--line, #c9b994); border-radius: 6px; background: var(--surface-raised, #fffaf0);
}
/* Beside and above the page it is part of the page: the cart and the toolbar's panels (z-index 4) open over it. */
.viewer-dock.is-beside { grid-area: 1 / 2; z-index: 3; position: sticky; top: var(--viewer-top); margin-top: var(--page-top, 0px); box-shadow: 0 8px 32px #0003; }
/* Theater: as wide as the window, out of the site's column, while the whole of it fits the height with the toolbar above. */
.viewer-dock.is-theater {
  --width: min(var(--client) - 16px, max(320px, (100svh - 196px) * 16 / 9));
  z-index: 3; width: var(--width); margin: 0 calc((100% - var(--width)) / 2) 1rem;
}
/* The docked cart (Cart.vue: 18 px from the corner, 66 px wide, from 701 px) passes over the bar's right end: keep the buttons left of it. */
@media (min-width: 701px) { .is-theater .viewer-dock-bar { padding-right: clamp(6px, (var(--width) - var(--client) + 2 * 96px) * 999, 88px); } }
/* Narrow screens: above the page, held at the top while it scrolls, and never so tall that the script is out of view. */
.viewer-dock.is-strip { position: sticky; top: var(--viewer-dock-top, 0px); width: min(100%, max(256px, 42svh * 16 / 9)); margin: 0 auto .75rem; box-shadow: 0 4px 12px rgb(0 0 0 / .14); }
/* Alone: the browser's full screen, or over the whole page where it has none. */
.viewer-dock.is-full {
  position: fixed; inset: 0; z-index: 1000; box-sizing: border-box; width: 100%; height: 100dvh; max-width: none; margin: 0; border: 0; border-radius: 0;
  grid-template-rows: auto minmax(0, 1fr) auto;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}
.viewer-dock-frame { display: block; width: 100%; aspect-ratio: 16 / 9; border: 0; background: #111; }
.is-full .viewer-dock-frame { height: 100%; aspect-ratio: auto; }
.viewer-dock-bar { display: flex; justify-content: flex-end; gap: .5rem; height: 44px; padding: 0 6px; }
.viewer-dock-layouts { display: flex; }
.viewer-dock-bar button, .viewer-dock-controls > button { border: 0; background: transparent; color: var(--ink, #24211b); box-shadow: none; }
.viewer-dock-bar button { display: grid; place-items: center; padding: 0; width: 44px; height: 44px; min-width: 44px; min-height: 44px; }
.viewer-dock-bar button[aria-pressed="true"] { background: linear-gradient(currentColor, currentColor) center bottom 5px / 22px 3px no-repeat; }
.viewer-dock-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0 .25rem; min-height: 56px; padding: 4px 6px; }
.viewer-dock-controls > button { display: inline-flex; align-items: center; justify-content: center; gap: .4rem; min-width: 44px; min-height: 44px; padding: 0 .5rem; font-weight: 400; }
.viewer-dock-controls > button:hover:not(:disabled), .viewer-dock-bar button:hover { background-color: var(--accent); color: var(--accent-ink); }
svg { width: 21px; height: 21px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.viewer-dock-balance { display: flex; align-items: center; margin: 0 0 0 .25rem; height: 44px; color: var(--ink, #24211b); }
/* As wide as the row has room for. The icons are at the outer edges, clear of the thumb at either end. */
.viewer-dock-balance button { display: flex; align-items: center; width: 26px; height: 44px; padding: 0; border: 0; background: transparent; color: inherit; box-shadow: none; }
.viewer-dock-balance button:last-child { justify-content: flex-end; }
.viewer-dock-balance button:hover:not(:disabled) { background: transparent; color: var(--accent, #923a2d); }
/* One tick for each step, under the middle of the thumb's 7 places. */
.viewer-dock-balance input { --thumb: 14px; appearance: none; width: 98px; height: 44px; margin: 0; padding: 0; border: 0; box-shadow: none; cursor: pointer;
  background: linear-gradient(currentColor, currentColor) center / calc(100% - var(--thumb)) 2px no-repeat,
    repeating-linear-gradient(90deg, currentColor 0 2px, transparent 2px calc((100% - 2px) / 6)) center / calc(100% - var(--thumb) + 2px) 12px no-repeat; }
.viewer-dock-balance input::-webkit-slider-runnable-track { height: 44px; background: none; }
.viewer-dock-balance input::-webkit-slider-thumb { appearance: none; width: var(--thumb); height: 22px; margin-top: 11px; border: 2px solid var(--surface-raised, #fffaf0); border-radius: 5px; background: var(--accent, #923a2d); }
.viewer-dock-balance input::-moz-range-track { background: none; }
.viewer-dock-balance input::-moz-range-thumb { box-sizing: border-box; width: var(--thumb); height: 22px; border: 2px solid var(--surface-raised, #fffaf0); border-radius: 5px; background: var(--accent, #923a2d); }
@container (max-width: 520px) { .viewer-dock-unfollow span { display: none; } }
/* Too narrow for one row: the balance goes to the free end of the bar, or where that is too short as well, to a second row. */
@container (min-width: 314px) and (max-width: 447px) {
  .viewer-dock-bar { gap: 0; padding-inline: 4px; }
  .viewer-dock-balance { position: absolute; top: 0; left: 4px; margin: 0; }
  .viewer-dock-balance button { width: 24px; }
  .viewer-dock-balance input { width: 80px; }
}
/* A phone on its side: the video at 42% of the height, and the controls beside it, in two rows where one is too short. */
@media (max-height: 499px) and (min-width: 480px) {
  .viewer-dock.is-strip { width: 100%; max-width: 48rem; grid-template-columns: min(42svh * 16 / 9, 100% - 250px) minmax(0, 1fr); }
  .is-strip .viewer-dock-frame { grid-area: 1 / 1 / 3 / 2; border-radius: 5px 0 0 5px; }
  .is-strip .viewer-dock-bar, .is-strip .viewer-dock-controls { grid-column: 2; }
  .is-strip .viewer-dock-unfollow span { display: none; }
  /* Theater there: the toolbar scrolls away, and the viewer has the window's height. */
  .viewer-dock.is-theater { --width: min(var(--client) - 16px, max(320px, (100svh - 102px) * 16 / 9)); }
}
/* Full screen there, from the width that has room for them: every button in one row under the video. */
@media (max-height: 499px) and (min-width: 640px) {
  .viewer-dock.is-full { grid-template: minmax(0, 1fr) auto / minmax(0, 1fr) auto; }
  .is-full .viewer-dock-frame { grid-area: 1 / 1 / 2 / 3; }
  .is-full .viewer-dock-controls { grid-area: 2 / 1; min-height: 44px; padding-block: 0; }
  .is-full .viewer-dock-bar { grid-area: 2 / 2; }
}
@media (max-height: 499px) and (min-width: 640px) and (max-width: 739px) { .is-full .viewer-dock-unfollow span { display: none; } }
/* Where the cart docks in the corner (Cart.vue, from 701 px) and the strip would reach it. */
@media (min-width: 701px) { .viewer-dock.is-strip { max-width: calc(100% - 120px); } }
.viewer-dock button:focus-visible, .viewer-dock input:focus-visible, .viewer-dock-frame:focus-visible { outline: 3px solid var(--focus, #923a2d); outline-offset: -3px; }
@media print { .viewer-dock { display: none !important; } }
</style>
