// The demo viewer's layouts (viewer-layout.ts): every cell of its states x events table, what is drawn, stored choices and reveal.
import assert from 'node:assert/strict';
import { initialLayout, pagePlacement, parseLayout, placement, reduceLayout, revealDelta,
  type LayoutEvent, type LayoutMode, type LayoutState, type PageLayout, type Placement } from './src/viewer-layout.ts';

// --- The table ---------------------------------------------------------------------------------------
const EVENTS = {
  open: { type: 'open' }, close: { type: 'close' },
  'choose beside': { type: 'choose', layout: 'beside', api: true }, 'choose theater': { type: 'choose', layout: 'theater', api: true },
  'choose full, browser can': { type: 'choose', layout: 'full', api: true }, 'choose full, browser cannot': { type: 'choose', layout: 'full', api: false },
  entered: { type: 'entered' }, exited: { type: 'exited' }, refused: { type: 'refused' }, escape: { type: 'escape' },
  wide: { type: 'width', wide: true }, narrow: { type: 'width', wide: false }, remount: { type: 'remount' },
} satisfies Record<string, LayoutEvent>;
type Name = keyof typeof EVENTS;
/** [next mode ('page': the chosen page layout), effect, saved]; undefined: nothing changes. */
type Cell = [LayoutMode | 'page', ('request' | 'exit')?, PageLayout?] | undefined;
const ign: Cell = undefined;
const inPage: Record<Name, Cell> = { open: ign, close: ['closed'], 'choose beside': ['beside', undefined, 'beside'], 'choose theater': ['theater', undefined, 'theater'],
  'choose full, browser can': ['entering', 'request'], 'choose full, browser cannot': ['filled'],
  entered: ['page', 'exit'], exited: ign, refused: ign, escape: ign, wide: ign, narrow: ign, remount: ign };
const TABLE: Record<LayoutMode, Record<Name, Cell>> = {
  closed: { open: ['page'], close: ign, 'choose beside': ign, 'choose theater': ign, 'choose full, browser can': ign, 'choose full, browser cannot': ign,
    entered: ['closed', 'exit'], exited: ign, refused: ign, escape: ign, wide: ign, narrow: ign, remount: ign },
  beside: inPage, theater: inPage,
  entering: { open: ign, close: ['closed'], 'choose beside': ['beside', undefined, 'beside'], 'choose theater': ['theater', undefined, 'theater'],
    'choose full, browser can': ign, 'choose full, browser cannot': ign, entered: ['full'], exited: ign, refused: ['filled'], escape: ign, wide: ign, narrow: ign, remount: ign },
  full: { open: ign, close: ['closed', 'exit'], 'choose beside': ['beside', 'exit', 'beside'], 'choose theater': ['theater', 'exit', 'theater'],
    'choose full, browser can': ['page', 'exit'], 'choose full, browser cannot': ['page', 'exit'], entered: ign, exited: ['page'], refused: ign, escape: ign, wide: ign, narrow: ign, remount: ign },
  filled: { open: ign, close: ['closed'], 'choose beside': ['beside', undefined, 'beside'], 'choose theater': ['theater', undefined, 'theater'],
    'choose full, browser can': ['page'], 'choose full, browser cannot': ['page'], entered: ['full'], exited: ign, refused: ign, escape: ['page'], wide: ign, narrow: ign, remount: ign },
};
let cells = 0;
for (const mode of Object.keys(TABLE) as LayoutMode[]) for (const name of Object.keys(EVENTS) as Name[]) {
  cells++;
  for (const page of mode === 'beside' || mode === 'theater' ? [mode] : ['beside', 'theater'] as const) for (const wide of [true, false]) {
    const from: LayoutState = Object.freeze({ mode, page, wide }), event = EVENTS[name], cell = TABLE[mode][name];
    const step = reduceLayout(from, event), next = cell?.[0] ?? mode;
    assert.deepEqual({ state: step.state, effect: step.effect, save: step.save }, { effect: cell?.[1], save: cell?.[2],
      state: { mode: next === 'page' ? page : next, page: cell?.[2] ?? page, wide: event.type === 'width' ? event.wide : wide } }, `${mode} (${page}, ${wide ? 'wide' : 'narrow'}) x ${name}`);
  }
}

// --- Whole journeys --------------------------------------------------------------------------------------
const run = (state: LayoutState, ...names: Name[]) => names.reduce<{ state: LayoutState; effects: string[]; saved: PageLayout[] }>((at, name) => {
  const step = reduceLayout(at.state, EVENTS[name]);
  return { state: step.state, effects: [...at.effects, ...step.effect ? [step.effect] : []], saved: [...at.saved, ...step.save ? [step.save] : []] };
}, { state, effects: [], saved: [] });
const start = initialLayout(null, true);
assert.deepEqual(start, { mode: 'closed', page: 'beside', wide: true });
assert.equal(run(initialLayout('theater', true), 'open').state.mode, 'theater', 'a remembered theater opens as theater');
{ // Escape in the browser's full screen: back to the layout before, nothing to undo, nothing saved.
  const there = run(start, 'open', 'choose theater', 'choose full, browser can', 'entered'), back = run(there.state, 'escape', 'exited');
  assert.equal(there.state.mode, 'full'); assert.equal(back.state.mode, 'theater'); assert.deepEqual([back.effects, back.saved], [[], []]);
}
assert.deepEqual(run(start, 'open', 'choose full, browser can', 'refused', 'escape').state.mode, 'beside', 'refused: filled, and Escape leaves it');
assert.deepEqual(run(start, 'open', 'choose full, browser can', 'choose theater', 'entered'), { state: { ...start, mode: 'theater', page: 'theater' }, effects: ['request', 'exit'], saved: ['theater'] }, 'granted too late');
assert.deepEqual(run(start, 'open', 'choose full, browser can', 'entered', 'close', 'exited', 'open').state, { ...start, mode: 'beside' }, 'full screen is not restored');

// --- What is drawn -------------------------------------------------------------------------------------------
for (const [mode, page, wide, drawn, under] of [
  ['closed', 'beside', true, 'closed', 'closed'], ['closed', 'theater', false, 'closed', 'closed'],
  ['beside', 'beside', true, 'beside', 'beside'], ['beside', 'beside', false, 'strip', 'strip'],
  ['theater', 'theater', true, 'theater', 'theater'], ['theater', 'theater', false, 'theater', 'theater'],
  ['entering', 'beside', true, 'beside', 'beside'], ['entering', 'beside', false, 'strip', 'strip'], ['entering', 'theater', true, 'theater', 'theater'],
  ['full', 'beside', true, 'full', 'beside'], ['full', 'beside', false, 'full', 'strip'], ['filled', 'theater', false, 'full', 'theater'], ['filled', 'beside', false, 'full', 'strip'],
] as [LayoutMode, PageLayout, boolean, Placement, Placement][])
  assert.deepEqual([placement({ mode, page, wide }), pagePlacement({ mode, page, wide })], [drawn, under], `${mode} ${page} ${wide}`);

// --- Stored choices ------------------------------------------------------------------------------------------
assert.equal(parseLayout('beside'), 'beside'); assert.equal(parseLayout('theater'), 'theater');
for (const raw of [null, '', 'full', 'filled', 'entering', 'nonsense', '"theater"', '{"x":700,"y":200,"width":500}']) assert.equal(parseLayout(raw), null, String(raw));

// --- Reveal ------------------------------------------------------------------------------------------------
const visible = { top: 60, bottom: 900 }, strip = { left: 0, right: 800, top: 60, bottom: 400 };
const span = (top: number, height = 20, left = 100, right = 400) => ({ top, bottom: top + height, left, right });
assert.equal(revealDelta(span(890), null, visible), 10, 'beside the page only the window counts'); assert.equal(revealDelta(span(400), null, visible), 0);
assert.equal(revealDelta(span(910), null, visible), 0, 'out of sight: not where the reader is');
assert.equal(revealDelta(span(150), strip, visible), -266, 'under the strip: 16 px below it');
assert.equal(revealDelta(span(500), strip, visible), 0, 'below it'); assert.equal(revealDelta(span(150, 20, 810, 990), strip, visible), 0, 'at its side');
assert.equal(revealDelta(span(300, 500), strip, visible), 0, 'a line taller than the space');
for (let top = -50; top < 950; top += 7) for (const height of [12, 90, 260]) {
  const delta = revealDelta(span(top, height), strip, visible);
  assert.equal(revealDelta(span(top - delta, height), strip, visible), 0, 'asked again, nothing more');
}
console.log(`viewer layout ok: ${cells} table cells`);
