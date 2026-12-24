import assert from 'node:assert/strict';
import { bulbBox, festiveSeason, hangLights, type Box, type TitleLine } from './src/festive-lights.ts';

// In season from 1 December to 6 January, by the visitor's local calendar.
for (const [date, expected] of [
  ['2026-11-30T23:59:59', false], ['2026-12-01T00:00:00', true], ['2026-12-25T12:00:00', true],
  ['2026-12-31T23:59:59', true], ['2027-01-06T23:59:59', true], ['2027-01-07T00:00:00', false], ['2026-07-04T12:00:00', false],
] as const) assert.equal(festiveSeason(new Date(date)), expected, date);

// A synthetic title: 30 px letters, 19 px advance, word gaps of 9 px.
function line(words: number[], x: number, capTop: number, baseline: number): TitleLine {
  const glyphs: Box[] = [];
  for (const letters of words) {
    for (let i = 0; i < letters; i++) { glyphs.push({ left: x, right: x + 18, top: capTop, bottom: baseline }); x += 19; }
    x += 9;
  }
  return { glyphs, capTop, baseline };
}
const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

const cases = {
  desktop: { lines: [line([3, 6, 6, 10], 0, 40, 61)], bounds: { left: -20, right: 640, top: 0, bottom: 100 }, fs: 30 },
  phone: { lines: [line([3, 6], 0, 30, 44), line([6, 10], 0, 52, 66)], bounds: { left: -8, right: 330, top: 4, bottom: 92 }, fs: 20 },
  narrow: { lines: [line([3, 6], 0, 30, 44), line([6], 0, 52, 66), line([10], 0, 74, 88)], bounds: { left: -8, right: 250, top: 4, bottom: 112 }, fs: 20 },
};
for (const [name, { lines, bounds, fs }] of Object.entries(cases)) {
  const lights = hangLights(lines, bounds, fs);
  assert.deepEqual(hangLights(lines, bounds, fs), lights, `${name}: the same title hangs the same way`);
  assert.ok(lights.bulbs.length >= 12, `${name}: a full string (${lights.bulbs.length})`);
  assert.ok(lights.wire.back || lights.wire.front, `${name}: there is a wire`);
  const glyphs = lines.flatMap(l => l.glyphs);
  lights.bulbs.forEach((b, i) => {
    const g = bulbBox(b);
    assert.ok(g.left >= bounds.left && g.right <= bounds.right && g.top >= bounds.top && g.bottom <= bounds.bottom, `${name}: bulb ${i} inside its bounds`);
    if (b.layer === 'front') for (const t of glyphs) assert.ok(!overlaps(g, t), `${name}: front bulb ${i} clear of the letters`);
    const prev = lights.bulbs[i - 1];
    if (prev) {
      assert.notEqual(prev.color, b.color, `${name}: neighbours ${i - 1},${i} differ in colour`);
      assert.notEqual(prev.phase, b.phase, `${name}: neighbours ${i - 1},${i} are never dark together`);
    }
  });
  for (const f of [0, 1, 2]) assert.ok(lights.bulbs.filter(b => b.phase === f).length < lights.bulbs.length / 2, `${name}: most bulbs lit in frame ${f}`);
  // Wrapped lines sit close together: no bulb hangs in the band between them, except at the turn past the shorter line's end.
  const end = (l: TitleLine) => Math.max(...l.glyphs.map(g => g.right));
  for (let i = 1; i < lines.length; i++) {
    const band = { top: lines[i - 1].baseline, bottom: lines[i].capTop }, right = Math.min(end(lines[i - 1]), end(lines[i]));
    for (const b of lights.bulbs) {
      const g = bulbBox(b);
      if (g.top < band.bottom && g.bottom > band.top) assert.ok(g.left > right - 1, `${name}: bulb between lines ${i - 1} and ${i} only at the turn`);
    }
  }
}
// Every bulb skipped rather than clipped when there is no room.
assert.equal(hangLights(cases.desktop.lines, { left: 0, right: 10, top: 0, bottom: 10 }, 30).bulbs.length, 0);
console.log('festive lights: ok');
