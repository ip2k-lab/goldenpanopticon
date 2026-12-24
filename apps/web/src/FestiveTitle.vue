<script setup lang="ts">
// The site title with a string of TF2-style Festive lights wound around its letters.
// Decorative only: every layer is aria-hidden and ignores the pointer.
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { festiveSeason, FRAME_COUNT, FRAME_MS, glowCenter, hangLights, type Box, type Layer, type Lights, type TitleLine } from './festive-lights';

const title = 'THE GOLDEN FRYING PANOPTICON';
const season = ref(false);
const root = ref<HTMLElement>();
const heading = ref<HTMLElement>();
const lights = shallowRef<Lights>();
// Where the title's own corner sits in the header; the layers are drawn in header coordinates.
const place = ref('');

const layers: Layer[] = ['back', 'front'];
const bulbs = (layer: Layer) => lights.value?.bulbs.filter(b => b.layer === layer) ?? [];
// C9 bulb, socket at the origin, tip at (0, 1); scaled per bulb.
const glassPath = 'M-.2 .3C-.36 .44-.34 .74 0 1C.34 .74 .36 .44 .2 .3Z';

let canvas: CanvasRenderingContext2D | null | undefined;
function measure() {
  const el = heading.value, box = root.value, header = box?.closest('header');
  const text = el?.firstChild;
  if (!el || !box || !header || !(text instanceof Text)) return;
  const origin = box.getBoundingClientRect();
  const style = getComputedStyle(el);
  const fontSize = parseFloat(style.fontSize);
  canvas ??= document.createElement('canvas').getContext('2d');
  if (!canvas) return;
  canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const metrics = canvas.measureText('H');
  const ascent = metrics.fontBoundingBoxAscent, content = ascent + metrics.fontBoundingBoxDescent;
  const capHeight = metrics.actualBoundingBoxAscent;
  const range = document.createRange();
  const lines: TitleLine[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text.data[i] === ' ') continue;
    range.setStart(text, i); range.setEnd(text, i + 1);
    const r = range.getBoundingClientRect();
    if (!r.width) continue;
    const baseline = r.top - origin.top + ascent * (r.height / content);
    const glyph: Box = { left: r.left - origin.left, right: r.right - origin.left, top: baseline - capHeight, bottom: baseline };
    const line = lines.find(l => Math.abs(l.baseline - baseline) < fontSize * 0.4);
    if (line) line.glyphs.push(glyph);
    else lines.push({ glyphs: [glyph], capTop: baseline - capHeight, baseline });
  }
  // Bulbs may hang anywhere in the header between the logo and the cart, never over a control.
  const head = header.getBoundingClientRect();
  const logo = header.querySelector('.site-logo')?.getBoundingClientRect();
  const cart = header.querySelector('.header-cart')?.getBoundingClientRect();
  const team = header.querySelector('.header-team svg')?.getBoundingClientRect();
  const leftEdge = Math.max(head.left + 2, logo ? logo.right - fontSize * 0.2 : origin.left);
  const rightEdge = Math.min(head.right - 2, cart ? cart.left - 6 : origin.right, team && team.width ? origin.right + fontSize * 1.6 : Infinity);
  const borderTop = parseFloat(getComputedStyle(header).borderTopWidth) || 0;
  const bounds: Box = {
    left: leftEdge - origin.left, right: rightEdge - origin.left,
    top: head.top + borderTop + 2 - origin.top, bottom: head.bottom - 3 - origin.top,
  };
  const hung = hangLights(lines.sort((a, b) => a.baseline - b.baseline), bounds, fontSize);
  // Each layer fills the header's padding box in CSS and clips there, so light never falls on the
  // navigation and a layer is never wider than the header, even before a resize is measured.
  place.value = `translate(${origin.left - head.left - header.clientLeft} ${origin.top - head.top - header.clientTop})`;
  lights.value = hung;
}

let pending = 0;
const schedule = () => { cancelAnimationFrame(pending); pending = requestAnimationFrame(measure); };
let resize: ResizeObserver | undefined, seen: IntersectionObserver | undefined;
let timer: ReturnType<typeof setInterval> | undefined, midnight: ReturnType<typeof setTimeout> | undefined;
let visible = true, frame = 0;
const still = [matchMedia('(prefers-reduced-motion: reduce)'), matchMedia('(forced-colors: active)')];

// The frame is written straight to the DOM: a tick restyles the bulbs and renders nothing.
function tick() { frame = (frame + 1) % FRAME_COUNT; if (root.value) root.value.dataset.frame = String(frame); }
function run() {
  const want = season.value && visible && !document.hidden && !still.some(m => m.matches);
  if (want && !timer) timer = setInterval(tick, FRAME_MS);
  if (!want && timer) { clearInterval(timer); timer = undefined; }
}

async function start() {
  await nextTick();
  measure();
  void document.fonts?.ready.then(schedule);
  const header = root.value?.closest('header');
  resize = new ResizeObserver(measure); // Before the paint, so a resize never shows the old string.
  if (root.value) resize.observe(root.value);
  // The logo and the cart too: a logo that loads late moves the title without resizing it.
  if (header) for (const el of [header, ...Array.from(header.children)]) resize.observe(el);
  seen = new IntersectionObserver(entries => { visible = entries.some(e => e.isIntersecting); run(); });
  if (header) seen.observe(header);
  run();
}
function stop() {
  cancelAnimationFrame(pending);
  resize?.disconnect(); seen?.disconnect(); resize = seen = undefined;
  run();
  lights.value = undefined;
}
// The season is checked again at each local midnight and whenever the tab comes back,
// so a tab left open across 1 December or 7 January changes with the calendar.
function checkSeason() {
  const now = new Date(), next = festiveSeason(now);
  if (next !== season.value) { season.value = next; void (next ? start() : stop()); }
  clearTimeout(midnight);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  midnight = setTimeout(checkSeason, tomorrow.getTime() - now.getTime() + 1000);
}
function wake() { if (!document.hidden) checkSeason(); run(); }
onMounted(() => {
  checkSeason();
  document.addEventListener('visibilitychange', wake);
  still.forEach(m => m.addEventListener('change', run));
});
onBeforeUnmount(() => {
  season.value = false;
  stop();
  clearTimeout(midnight);
  document.removeEventListener('visibilitychange', wake);
  still.forEach(m => m.removeEventListener('change', run));
});
</script>

<template>
  <div ref="root" class="festive-title" data-frame="0">
    <template v-if="season && lights">
      <!-- One light layer above the letters: every bulb lights what is next to it. -->
      <svg class="festive-halo" aria-hidden="true" focusable="false">
        <g :transform="place"><circle v-for="(b, i) in lights.bulbs" :key="i" :class="['halo', b.color]" :data-phase="b.phase"
          :cx="glowCenter(b).x" :cy="glowCenter(b).y"
          :r="lights.halo" /></g>
      </svg>
      <template v-for="layer in layers" :key="layer">
        <svg :class="['festive-string', layer]" aria-hidden="true" focusable="false">
          <g :transform="place">
          <path v-if="lights.wire[layer]" class="wire" :d="lights.wire[layer]" :stroke-width="lights.width" />
          <path v-if="lights.wire[layer]" class="wire-twist" :d="lights.wire[layer]" :stroke-width="lights.width * .55" :stroke-dasharray="`${lights.width * 1.4} ${lights.width * 1.4}`" />
          <g v-for="(b, i) in bulbs(layer)" :key="i" :class="['bulb', b.color]" :data-phase="b.phase"
            :transform="`translate(${b.x.toFixed(1)} ${b.y.toFixed(1)}) rotate(${b.angle.toFixed(1)}) scale(${b.size.toFixed(2)})`">
            <path class="glass" :d="glassPath" />
            <path class="shine" d="M-.09 .4C-.17 .5-.17 .64-.1 .75" />
            <rect class="socket" x="-.17" y="-.04" width=".34" height=".36" rx=".05" />
            <path class="ribs" d="M-.17 .08H.17M-.17 .19H.17" />
          </g>
          </g>
        </svg>
      </template>
      <svg class="festive-defs" aria-hidden="true" focusable="false" width="0" height="0">
        <defs>
          <!-- Glass: bright crown to deep foot, as in the Festive light textures. -->
          <linearGradient v-for="[name, top, mid, foot] in [['red','#fc4300','#e91100','#a50800'],['lime','#c3ff47','#a4f800','#7fc200'],['gold','#ffe073','#ffc708','#e0aa00'],['cyan','#3ff8fc','#2bd0f1','#1d9cc4'],['orange','#ffd35d','#ff900d','#e07800']]" :key="name"
            :id="`festive-glass-${name}`" x1="0" y1="1" x2="0" y2="0.3">
            <stop offset="0" :stop-color="top" /><stop offset=".55" :stop-color="mid" /><stop offset="1" :stop-color="foot" />
          </linearGradient>
          <radialGradient v-for="[name, glow] in [['red','#ff3a10'],['lime','#b4ff30'],['gold','#ffd23a'],['cyan','#40e4ff'],['orange','#ffa030']]" :key="name" :id="`festive-halo-${name}`">
            <stop offset="0" :stop-color="glow" stop-opacity=".85" />
            <stop offset=".22" :stop-color="glow" stop-opacity=".42" />
            <stop offset=".55" :stop-color="glow" stop-opacity=".12" />
            <stop offset="1" :stop-color="glow" stop-opacity="0" />
          </radialGradient>
        </defs>
      </svg>
    </template>
    <h1 ref="heading" class="site-title">{{ title }}</h1>
  </div>
</template>
