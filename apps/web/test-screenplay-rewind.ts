import assert from 'node:assert/strict';
import { test } from 'node:test';
import { physicalRewindTarget } from './src/screenplay-rewind.ts';
import type { ScreenplayLayout } from './src/screenplay-pdf.ts';
import type { ScreenplayEntry } from './src/screenplay-state.ts';
const entries = [0, 1, 2, 3].map(i => ({ type: 'voice', line: { clip_id: String(i) } })) as ScreenplayEntry[];
const body = (entryIndex: number, y: number) => ({ kind: 'text', part: 'body', entryIndex, y });
const layout = { pages: [
  { number: 1, elements: [] }, // cover
  { number: 2, elements: [body(0, 100), body(1, 420), body(2, 700)] },
  { number: 3, elements: [body(2, 80), body(3, 420)] },
] } as unknown as ScreenplayLayout;
test('rewind uses paper geometry across pages and does not target front matter', () => {
  assert.deepEqual(physicalRewindTarget(layout, entries, '3', 3), { line: entries[2].line, page: 3 });
  assert.deepEqual(physicalRewindTarget(layout, entries, '2', 3), { line: entries[0].line, page: 2 });
  assert.deepEqual(physicalRewindTarget(layout, entries, '0', 2), { line: entries[0].line, page: 2 });
  assert.equal(physicalRewindTarget(layout, entries, 'missing', 1), undefined);
});
