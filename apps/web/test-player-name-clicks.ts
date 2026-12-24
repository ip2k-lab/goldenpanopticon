// What a player's name does (src/player-name-clicks.ts): one case per cell of name kind x viewer x input.
// The expected table is written out here, not read from the module. Synthetic identifiers only.
import assert from 'node:assert/strict';
import { NAME_TABLE, activateName, nameInput, nameKind, nameSemantics, profileId,
  type NameAction, type NameClicks, type NameInput, type NameKind, type NameTarget } from './src/player-name-clicks.ts';
import type { TranscriptLine } from './src/transcript-state.ts';

const ID = (76561202255225728n + 987654321n).toString(); // The top of the ID range, far above any account.
const line = { clip_id: 'clip', demo_id: 'ab'.repeat(32), speaker_name: 'Speaker One', steam_id: ID, transcript: 'line', recorded_at: null,
  demo_time_ms: 61_000, round_time_ms: null, source_ordinal: 1, audio_url: '/clip', words: [] } as unknown as TranscriptLine;
const untimed = { ...line, demo_time_ms: null } as unknown as TranscriptLine;
const href = '#speaker/' + ID;
const TARGETS: Record<NameKind, NameTarget> = {
  line: { kind: 'line', name: 'SPEAKER ONE', href, line },
  'line-unknown': { kind: 'line-unknown', name: 'SPEAKER TWO', line },
  player: { kind: 'player', name: 'Speaker Three', href: 'https://example.test/' + href },
  details: { kind: 'details', name: 'Speaker One', href },
};

const INPUTS = ['click', 'enter', 'space', 'modified', 'middle', 'menu', 'held', 'selection'] as const satisfies readonly NameInput[];
const E: Record<string, Record<typeof INPUTS[number], NameAction>> = {
  //                       click              enter              space              modified            middle            menu            held          selection
  'line/closed':         { click: 'native', enter: 'native', space: 'native', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'native' },
  'line/open':           { click: 'line',   enter: 'line',   space: 'line',   modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'none' },
  'line-unknown/closed': { click: 'native', enter: 'native', space: 'native', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'native' },
  'line-unknown/open':   { click: 'line',   enter: 'line',   space: 'line',   modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'none' },
  'player/closed':       { click: 'native', enter: 'native', space: 'native', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'native' },
  'player/open':         { click: 'follow', enter: 'follow', space: 'follow', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'none' },
  'details/closed':      { click: 'native', enter: 'native', space: 'native', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'native' },
  'details/open':        { click: 'native', enter: 'native', space: 'native', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'native' },
};
const plain = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
const EVENTS: Record<NameInput, { event: Record<string, unknown>; selecting?: boolean }[]> = {
  click: [{ event: { button: 0, detail: 1 } }, { event: { button: 0, detail: 0 }, selecting: true }], // a tap; an AT press while text is selected
  enter: [{ event: { key: 'Enter' } }, { event: { key: 'Enter' }, selecting: true }],
  space: [{ event: { key: ' ' } }],
  modified: (['ctrlKey', 'metaKey', 'shiftKey', 'altKey'] as const).flatMap(key =>
    [{ event: { button: 0, detail: 1, [key]: true } }, { event: { key: 'Enter', [key]: true } }]),
  middle: [{ event: { button: 1, detail: 1 } }],
  menu: [{ event: { button: 2, detail: 1 } }],
  held: [{ event: { button: 0, detail: 1, defaultPrevented: true } }, { event: { button: 0, detail: 1, defaultPrevented: true }, selecting: true }],
  selection: [{ event: { button: 0, detail: 1 }, selecting: true }, { event: { button: 0, detail: 2 } }],
};

let cells = 0;
for (const kind of Object.keys(TARGETS) as NameKind[]) for (const viewer of ['closed', 'open'] as const) for (const input of INPUTS) {
  const cell = `${kind}/${viewer}/${input}`, want = E[`${kind}/${viewer}`][input];
  assert.equal(NAME_TABLE[kind][viewer][input], want, cell);
  cells++;
  for (const { event, selecting = false } of EVENTS[input]) {
    const did: unknown[] = [];
    let prevented = 0;
    const clicks: NameClicks = { open: { value: viewer === 'open' }, timed: () => true, playLine: l => did.push(['line', l]), follow: id => did.push(['follow', id]) };
    const full = { ...plain, ...event, preventDefault: () => { prevented++; } };
    assert.equal(nameInput(full, selecting), input, cell);
    assert.equal(activateName(TARGETS[kind], full, clicks, selecting), want, cell);
    assert.equal(prevented, want === 'native' ? 0 : 1, cell + ': the browser follows the link only for native');
    assert.deepEqual(did, want === 'line' ? [['line', line]] : want === 'follow' ? [['follow', ID]] : [], cell);
  }
}
assert.equal(cells, 64);
assert.equal(Object.keys(NAME_TABLE).length * 2 * INPUTS.length, cells, 'no cell outside the expected table');

// Other keys are the paper's: arrows, Tab, and the details shortcuts.
for (const key of ['Tab', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'F10', 'ContextMenu', 'a'])
  assert.equal(activateName(TARGETS.line, { ...plain, shiftKey: key === 'F10', key, preventDefault: () => assert.fail(key) },
    { open: { value: true }, timed: () => true, playLine: () => assert.fail(key), follow: () => assert.fail(key) }, false), 'native');
// No transcript page around it (a standalone paper): the viewer is closed.
assert.equal(activateName(TARGETS.line, { ...plain, button: 0, detail: 1, preventDefault: () => assert.fail('prevented') }, undefined, false), 'native');

// Kinds, the profile id in both link forms, and what assistive technology is told.
assert.deepEqual([nameKind({ href, line }), nameKind({ line }), nameKind({ href }), nameKind({ href, details: true })], ['line', 'line-unknown', 'player', 'details']);
assert.equal(profileId(href), ID);
assert.equal(profileId('https://example.test/' + href), ID);
const say = (target: NameTarget, open: boolean) => nameSemantics(target, open);
assert.deepEqual(say(TARGETS.line, false), { label: 'SPEAKER ONE, profile, opens in a new tab' });
assert.deepEqual(say(TARGETS.line, true), { role: 'button', label: 'SPEAKER ONE, watch from this line' });
assert.deepEqual(say({ ...TARGETS.line, line: untimed }, true), { role: 'button', label: 'SPEAKER ONE, play this line' });
assert.deepEqual(say(TARGETS['line-unknown'], false), {}, 'plain text');
assert.deepEqual(say(TARGETS['line-unknown'], true), { role: 'button', label: 'SPEAKER TWO, watch from this line' });
assert.deepEqual(say(TARGETS.player, false), { label: 'Speaker Three, profile, opens in a new tab' });
assert.deepEqual(say(TARGETS.player, true), { role: 'button', label: 'Speaker Three, follow in the demo viewer' });
assert.deepEqual(say(TARGETS.details, true), say(TARGETS.details, false));
console.log(`player names ok: ${cells} cells`);
