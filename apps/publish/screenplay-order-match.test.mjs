import { test } from 'node:test';
import { deepStrictEqual, throws } from 'node:assert';
import { matchScreenplayOrder } from './screenplay-order-match.mjs';

const selected = () => ({ voice: [{ sourceId: 't2', persistedId: 'clip2' }], gameplay: [], native: [{ sourceId: 'e1', persistedId: 'event1' }], chat: [] });
const witnesses = () => [
  { family: 'voice', id: 't1', source_event_order: 1 },
  { family: 'native', id: 'e1', source_event_order: 2 },
  { family: 'voice', id: 't2', source_event_order: 3 },
];

test('selects admitted IDs without changing producer order or closing private gaps', () => {
  deepStrictEqual(matchScreenplayOrder(witnesses(), selected()), [
    { family: 'native', persistedId: 'event1', sourceEventOrder: 2 },
    { family: 'voice', persistedId: 'clip2', sourceEventOrder: 3 },
  ]);
});

test('rejects missing, duplicate, and non-dense witnesses and catalog identities', () => {
  throws(() => matchScreenplayOrder(witnesses().slice(0, 2), selected()), /lacks witness/);
  throws(() => matchScreenplayOrder([...witnesses(), { family: 'voice', id: 't2', source_event_order: 4 }], selected()), /duplicate source witness/);
  const gap = witnesses(); gap[1].source_event_order = 4;
  throws(() => matchScreenplayOrder(gap, selected()), /non-dense/);
  const dup = selected(); dup.voice.push({ sourceId: 't2', persistedId: 'other' });
  throws(() => matchScreenplayOrder(witnesses(), dup), /duplicate selected/);
  const absent = selected(); delete absent.chat;
  throws(() => matchScreenplayOrder(witnesses(), absent), /missing selected family/);
});
