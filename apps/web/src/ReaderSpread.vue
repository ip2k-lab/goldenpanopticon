<script setup lang="ts">
// The page and the demo viewer: facing pages, the viewer above the page (theater, or a strip held there in a window too
// narrow for two columns), or the viewer alone (full screen). The viewer keeps one place in the DOM throughout (its iframe
// would reload if it moved); only classes change, and the page in the slot is never remounted. The states are
// viewer-layout.ts.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import ViewerDock from './ViewerDock.vue';
import { initialLayout, pagePlacement, parseLayout, placement as placementOf, reduceLayout, revealDelta, type Layout, type LayoutEvent, type LayoutState, type Placement } from './viewer-layout';
import type { ViewerTransportState } from './viewer-transport';
import type { Command, Phase } from './sync-controller';

const props = defineProps<{ open: boolean; demo?: string; mount: number; phase: Phase; following: boolean; transport: ViewerTransportState;
  /** The viewer has a game/voice balance. */
  balance: boolean;
  /** The table needs more width than the page before the viewer fits beside it. */
  table: boolean; fitPage: boolean;
  /** The line being spoken in the demo. */
  clipId?: string }>();
const emit = defineEmits<{ message: [data: unknown]; bad: []; first: []; rewind: []; toggle: []; stop: []; unfollow: []; retry: []; close: [] }>();
const root = ref<HTMLElement>(), pageColumn = ref<HTMLElement>(), dock = ref<InstanceType<typeof ViewerDock>>();

const KEY = 'panopticon.viewer-panel';
function remembered() { try { return parseLayout(localStorage.getItem(KEY)); } catch { return null; } }
const browser = typeof window !== 'undefined';
// Below these the page would be too small to read beside a viewer of any use: the viewer goes above it.
const PAPER = '(min-height: 500px) and (min-width: 1000px) and (min-aspect-ratio: 4/5), (min-height: 500px) and (min-width: 1200px)';
const TABLE = '(min-height: 500px) and (min-width: 1260px)';
const isWide = () => browser && matchMedia(props.table ? TABLE : PAPER).matches;
const layout = shallowRef<LayoutState>(initialLayout(browser ? remembered() : null, isWide()));
function dispatch(event: LayoutEvent) {
  const step = reduceLayout(layout.value, event);
  if (step.save) try { localStorage.setItem(KEY, step.save); } catch { /* Kept for this page only. */ }
  layout.value = step.state;
  if (step.effect === 'request') void request();
  if (step.effect === 'exit' && document.fullscreenElement) void document.exitFullscreen().catch(() => { /* It has ended already. */ });
}
const clientWidth = ref(0);
function resized() { clientWidth.value = document.documentElement.clientWidth; dispatch({ type: 'width', wide: isWide() }); }
watch(() => props.table, resized, { flush: 'sync' });
watch(() => props.open, open => dispatch({ type: open ? 'open' : 'close' }), { flush: 'sync', immediate: true });
const under = computed(() => pagePlacement(layout.value)), placement = computed(() => placementOf(layout.value));

/** Asked within the reader's click, or the browser refuses. */
async function request() {
  const panel = dock.value?.element();
  try { await panel?.requestFullscreen(); } catch { /* Refused: the viewer fills the page instead. */ }
  dispatch({ type: panel && document.fullscreenElement === panel ? 'entered' : 'refused' });
}
const fullscreenChanged = () => dispatch({ type: document.fullscreenElement && document.fullscreenElement === dock.value?.element() ? 'entered' : 'exited' });
/** Where the page was when full screen was chosen: the browser may move it while the window changes size. */
let left: { y: number; under: Placement; width: number; line?: Element; top: number } | undefined;
function choose(chosen: Layout) {
  if (chosen === 'full' && placement.value !== 'full') {
    const line = lineAtHand();
    left = { y: scrollY, under: placement.value, width: innerWidth, line, top: line?.getBoundingClientRect().top ?? 0 };
  }
  dispatch({ type: 'choose', layout: chosen, api: !!document.fullscreenEnabled && !!dock.value?.element()?.requestFullscreen });
}
function escape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || layout.value.mode !== 'filled') return;
  event.preventDefault();
  dispatch({ type: 'escape' });
}
// Alone on the screen: what is behind the viewer takes no focus, and does not scroll.
let hidden: Element[] = [];
function alone(on: boolean) {
  document.documentElement.classList.toggle('viewer-alone', on);
  for (const node of hidden) node.removeAttribute('inert');
  hidden = [];
  for (let node: Element | null | undefined = on ? dock.value?.element() : null; node && node !== document.body; node = node.parentElement)
    for (const other of Array.from(node.parentElement?.children ?? [])) if (other !== node && !other.hasAttribute('inert')) { other.setAttribute('inert', ''); hidden.push(other); }
}
watch(placement, now => alone(now === 'full'), { flush: 'post' });

// Another layout changes the page's width and what is above it: keep the line the reader is on.
const marks = () => Array.from(pageColumn.value?.querySelectorAll<HTMLElement | SVGElement>('[data-clip-id], [data-entry-index]') ?? []).filter(node => node.getClientRects().length);
const spoken = () => marks().filter(node => props.clipId && node.dataset.clipId === props.clipId);
const onScreen = (node: Element) => { const box = node.getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight; };
/** The line the reader is on: the spoken one, or the one nearest the middle of the window. */
function lineAtHand() {
  const middle = innerHeight / 2, distance = (node: Element) => Math.abs(node.getBoundingClientRect().top - middle);
  return spoken().find(onScreen) ?? marks().filter(onScreen).sort((a, b) => distance(a) - distance(b))[0];
}
const scrollTo = (top: number) => window.scrollTo({ top, behavior: 'instant' });
const frames = async (count: number) => { while (count--) await new Promise(requestAnimationFrame); };
function holdScroll() { // The browser's own correction would be added to ours.
  const html = document.documentElement;
  html.style.overflowAnchor = 'none';
  requestAnimationFrame(() => { html.style.overflowAnchor = ''; });
}
/** The whole theater in the window, with the toolbar above it where both fit. */
function showTheater() {
  const box = dock.value?.box(), tools = root.value?.previousElementSibling?.getBoundingClientRect().height ?? 0;
  if (!box) return;
  const top = Math.max(dock.value!.headerHeight() + 8, Math.min(tools + 8, innerHeight - box.height - 8));
  scrollTo(scrollY + box.top - top);
}
// Out of full screen, the window gets its size back when the browser is done with its animation, and that may change the
// layout once more. Until then the place is restored again at every size, from what was at hand when it was chosen.
let returning: typeof left, trips = 0;
async function comeBack(from: NonNullable<typeof left>) {
  const trip = ++trips, end = performance.now() + 1500, said = props.clipId;
  // A line spoken since then has the page, as it would have without full screen.
  const again = () => props.clipId === said || placement.value === 'theater' ? restore(from) : showSpoken();
  returning = from;
  holdScroll();
  await nextTick();
  for (let size = ''; trip === trips && performance.now() < end; await frames(1)) {
    if (size === innerWidth + 'x' + innerHeight) continue;
    size = innerWidth + 'x' + innerHeight;
    align();
    again();
    await frames(2);
    if (trip === trips) again();
  }
  if (trip === trips) returning = undefined;
}
/** The reader scrolls: the page is theirs, though the window still changes (a phone's address bar goes as they do). */
function takeOver(event: Event) {
  if (!returning || event instanceof KeyboardEvent && !/^(Arrow|Page|Home|End| $)/.test(event.key)) return;
  trips++;
  returning = undefined;
}
const OWN_SCROLL = ['wheel', 'touchmove', 'keydown'] as const;
function showSpoken() {
  const lines = spoken();
  if (lines.length && !lines.some(onScreen)) scrollTo(scrollY + lines[0].getBoundingClientRect().top - innerHeight / 2);
  reveal(lines);
}
function restore(from: NonNullable<typeof left>) {
  const same = placement.value === from.under && innerWidth === from.width;
  if (same || !from.y) scrollTo(from.y);
  if (placement.value === 'theater') { if (!same) showTheater(); return; }
  if (same) { reveal(spoken()); return; }
  // Another width may have drawn the line anew: the paper has a second form for phones. Another demo has no such line.
  const shown = (node?: Element) => !!node?.getClientRects().length, { clipId, entryKey } = (from.line as HTMLElement | undefined)?.dataset ?? {};
  const line = shown(from.line) ? from.line : marks().find(node => clipId ? node.dataset.clipId === clipId : entryKey && node.dataset.entryKey === entryKey);
  if (line && (from.y || !onScreen(line))) {
    const box = line.getBoundingClientRect();
    scrollBy({ top: box.top - (from.top + box.height <= innerHeight ? from.top : (innerHeight - box.height) / 2), behavior: 'instant' });
  }
  reveal(spoken().length ? spoken() : line ? [line] : []);
}
watch([placement, under, () => props.fitPage], async ([now, page, fit], [was, , fitted]) => {
  if (!browser) return;
  if (now === 'full') { trips++; returning = undefined; return; }
  if (fit !== fitted) { trips++; returning = undefined; } // Another size of page: the old offset means nothing on it.
  const from = was === 'full' ? left : returning;
  if (from) { void comeBack(from); return; }
  const line = lineAtHand(), before = line?.getBoundingClientRect().top;
  holdScroll();
  await nextTick();
  align();
  if (page === 'theater') { if (was !== 'theater') showTheater(); return; }
  // At the top of the page the reader is on the heading: stay there while the line is still in view.
  if (line?.isConnected && before !== undefined && (scrollY > 0 || !onScreen(line)))
    window.scrollBy({ top: line.getBoundingClientRect().top - before, behavior: 'instant' });
  reveal(spoken().length ? spoken() : line?.isConnected ? [line] : []);
}, { flush: 'pre' });

function inView() {
  const box = dock.value?.box();
  if (!box) return false;
  const middle = (box.top + box.bottom) / 2;
  return middle > 0 && middle < innerHeight;
}
/**
 * The page stays where the reader left it: while the viewer has the screen, and in theater, where following the demo would
 * scroll the video away. A place the reader chose (`chosen`) still scrolls there once the video is out of view.
 */
const holds = (chosen: boolean) => placement.value === 'full' || placement.value === 'theater' && (!chosen || inView());

/** Scroll a line into the window and out from under the strip (viewer-layout.ts `revealDelta`). */
function reveal(lines: Element[]) {
  const box = dock.value?.box();
  if (!box || !lines.length || placement.value !== 'beside' && placement.value !== 'strip') return;
  const nodes = lines.map(node => node.getBoundingClientRect()), strip = placement.value === 'strip' ? box : null;
  const visible = { top: strip ? box.top : 0, bottom: innerHeight };
  const whole = { left: Math.min(...nodes.map(n => n.left)), right: Math.max(...nodes.map(n => n.right)), top: Math.min(...nodes.map(n => n.top)), bottom: Math.max(...nodes.map(n => n.bottom)) };
  const by = revealDelta(whole, strip, visible) || revealDelta(nodes[0], strip, visible);
  if (by) window.scrollBy({ top: by, behavior: 'instant' });
}
/** The page's own (smooth) scroll to the line has ended. */
async function settled() {
  for (let at = NaN, tries = 0; at !== scrollY && tries < 60; tries++) { at = scrollY; await frames(2); }
}

// The viewer's top is level with the page's, below its page buttons. Bounded, so an opened Contents list does not push it away.
const pageTop = ref(0);
function align() {
  const sheet = pageColumn.value?.querySelector('.physical-sheet, .voice-table-scroll');
  if (sheet && root.value) pageTop.value = Math.max(0, Math.min(160, Math.round(sheet.getBoundingClientRect().top - root.value.getBoundingClientRect().top)));
}
let sizes: ResizeObserver | undefined;
onMounted(() => {
  window.addEventListener('resize', resized);
  window.addEventListener('keydown', escape);
  for (const type of OWN_SCROLL) window.addEventListener(type, takeOver, { passive: true });
  document.addEventListener('fullscreenchange', fullscreenChanged);
  resized();
  if (typeof ResizeObserver === 'function') { sizes = new ResizeObserver(align); sizes.observe(pageColumn.value!); }
  align();
});
onBeforeUnmount(() => {
  trips++;
  dispatch({ type: 'close' });
  alone(false);
  window.removeEventListener('resize', resized);
  window.removeEventListener('keydown', escape);
  for (const type of OWN_SCROLL) window.removeEventListener(type, takeOver);
  document.removeEventListener('fullscreenchange', fullscreenChanged);
  sizes?.disconnect();
});
defineExpose({ post: (msg: Command) => dock.value?.post(msg), focusControls: () => dock.value?.focusControls(), holds,
  /** Bring the spoken line, or the given place on the page, clear of the viewer. */
  reveal: async (node?: Element) => { await settled(); reveal(node ? [node] : spoken()); } });
</script>
<template>
  <div ref="root" class="reader-spread" :class="['is-' + under, { 'has-table': table, 'fit-page': fitPage }]" :style="{ '--page-top': pageTop + 'px', '--client': clientWidth + 'px' }">
    <ViewerDock v-if="open && demo" ref="dock" :demo="demo" :mount="mount" :phase="phase" :following="following" :transport="transport" :balance="balance"
      :placement="placement" :page="layout.page" :wide="layout.wide" @choose="choose" @escape="escape"
      @message="emit('message', $event)" @bad="emit('bad')" @first="emit('first')" @rewind="emit('rewind')" @toggle="emit('toggle')" @stop="emit('stop')"
      @unfollow="emit('unfollow')" @retry="emit('retry')" @close="emit('close')" />
    <div ref="pageColumn" class="reader-page"><slot /></div>
  </div>
</template>
<style scoped>
/* Facing pages. The page keeps the size it has alone while there is room (as ScreenplayDocument's .physical-sheet), the
   viewer is as wide as the page, and on large windows the pair is wider than the site's column. */
.reader-spread.is-beside {
  --avail: calc(100vw - 88px); --gap: 1.5rem; --least: 400px;
  --alone: 816px;
  --sheet: min(var(--alone), max((var(--avail) - var(--gap)) / 2, min(528px, var(--avail) - var(--gap) - var(--least))));
  /* In a short window, no taller than fits under the cart (below) with its bar and controls. */
  --viewer: max(var(--least), min(var(--sheet), var(--avail) - var(--gap) - var(--sheet), (100svh - 198px) * 16 / 9));
  /* The docked cart (Cart.vue: 18 px from the corner, 66 x 53 px) takes the right 84 px of the window: where the viewer
     reaches that far, it stays below the cart. The factor turns "by how much" into "at all". */
  --viewer-top: clamp(1rem, (var(--sheet) + var(--gap) + var(--viewer) - 100vw + 2 * 96px) * 999, 84px);
  display: grid; grid-template-columns: var(--sheet) var(--viewer); column-gap: var(--gap); align-items: start;
  width: calc(var(--sheet) + var(--gap) + var(--viewer)); margin-inline: calc((100% - var(--sheet) - var(--gap) - var(--viewer)) / 2);
}
.reader-spread.is-beside.fit-page { --alone: min(816px, (100svh - 160px) * 612 / 792); }
.reader-spread.is-beside.has-table {
  --viewer: clamp(var(--least), var(--avail) - var(--gap) - 816px, min(640px, (100svh - 198px) * 16 / 9));
  --sheet: min(1168px, var(--avail) - var(--gap) - var(--viewer));
}
.is-beside > .reader-page { grid-area: 1 / 1; min-width: 0; }
@media print { .reader-spread.is-beside { display: block; width: auto; margin: 0; } }
:global(html.viewer-alone) { overflow: hidden; }
</style>
