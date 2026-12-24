import assert from 'node:assert/strict';
import {
  appendRecordedWord,
  applyCompletion,
  recordedWordEdit,
  type Completion,
} from './src/mememelder-vocabulary-state.ts';
assert.equal(appendRecordedWord('first phrase', 'last'), 'first phrase last ');
assert.equal(appendRecordedWord('first ', 'first'), 'first first ');
assert.equal(appendRecordedWord('', "don't"), "don't ");
assert.equal(appendRecordedWord('word '.repeat(100), 'last'), undefined);
assert.equal(appendRecordedWord('x'.repeat(1000), 'last'), undefined);
assert.equal(appendRecordedWord('😀 हिन्दی ', 'go'), '😀 हिन्दی go ');
const completion: Completion = {
  snapshot: '1',
  steamid: '76561198000000000',
  text: 'go ＤＯ',
  replace: { start: 3, end: 5 },
  prefix: 'do',
  context: ['go'],
  suggestions: [{ token: "don't", count: 2 }],
};
assert.equal(applyCompletion('go ＤＯ', completion, "don't"), "go don't ");
assert.equal(applyCompletion('changed', completion, "don't"), undefined);
assert.equal(applyCompletion('go ＤＯ', completion, 'invented'), undefined);
assert.equal(
  applyCompletion('go ＤＯ', { ...completion, replace: { start: -1, end: 5 } }, "don't"),
  undefined,
);
console.log(
  'Mememelder append, Unicode replacement, repeated words and stale completion guards passed',
);

assert.equal(
  applyCompletion(
    'go.',
    { ...completion, text: 'go.', prefix: '', replace: { start: 3, end: 3 } },
    "don't",
  ),
  "go. don't ",
);

const { reconcilePicks, phraseTokens, occurrencePage, exactResponse } = await import('./src/mememelder-vocabulary-state.ts');
const pin = (position: number, occurrence_id = `take-${position}`) => ({ position, occurrence_id });
assert.deepEqual(phraseTokens("😀 don't ＤＯ a’b"), ["don't", 'ＤＯ', 'a’b']);
assert.deepEqual(reconcilePicks('go go', 'go go', [pin(0), pin(1)]), [pin(0), pin(1)]);
assert.deepEqual(reconcilePicks('go go', 'go', [pin(0), pin(1)]), []);
assert.deepEqual(reconcilePicks('go', 'go go', [pin(0)]), []);
assert.deepEqual(reconcilePicks('red go blue', 'red fast go blue', [pin(0), pin(1), pin(2)]), [pin(0), pin(2, 'take-1'), pin(3, 'take-2')]);
assert.deepEqual(reconcilePicks('red go blue', 'red stop blue', [pin(0), pin(1), pin(2)]), [pin(0), pin(2)]);
assert.deepEqual(reconcilePicks('go go blue', 'go blue', [pin(0), pin(1), pin(2)]), [pin(1, 'take-2')]);
assert.deepEqual(reconcilePicks('go blue', 'GO blue', [pin(0), pin(1)]), [pin(1)]);
assert.deepEqual(reconcilePicks('go blue', 'go, blue!', [pin(0), pin(1)]), [pin(0), pin(1)]);
assert.deepEqual(reconcilePicks('one two', '', [pin(0), pin(1)]), []);
assert.deepEqual(reconcilePicks('go blue', 'blue go', [pin(0), pin(1)]), []);
const page = { snapshot: '7', word: 'go', occurrences: [], next: 'opaque+/=' };
assert.equal(occurrencePage(page, '7', 'go'), page);
assert.throws(() => occurrencePage(page, '8', 'go'), /Recordings changed/);
assert.throws(() => occurrencePage(page, '7', 'stop'), /Recordings changed/);
for (const status of [400, 409, 410]) {
  await assert.rejects(() => exactResponse(new Response('{}', { status })), status === 410 ? /snapshot expired/ : /selected recording/);
}
console.log('Exact picks: repeated-word ambiguity, edit mapping, punctuation, page identity and explicit 400/409/410 errors passed');

// Exhaustive small repeated-token edits: compare against every maximal matching,
// rather than duplicating the production dynamic-programming implementation.
function matchings(a: string[], b: string[], i = 0, j = 0): [number, number][][] {
  if (i === a.length || j === b.length) return [[]];
  const paths = [...matchings(a, b, i + 1, j), ...matchings(a, b, i, j + 1)];
  if (a[i] === b[j]) paths.push(...matchings(a, b, i + 1, j + 1).map(path => [[i, j] as [number, number], ...path]));
  const longest = Math.max(...paths.map(path => path.length));
  return paths.filter(path => path.length === longest);
}
const sequences = [[], ...Array.from({ length: 4 }, (_, n) =>
  Array.from({ length: 2 ** (n + 1) }, (_, bits) =>
    Array.from({ length: n + 1 }, (_, i) => bits & 2 ** i ? 'a' : 'b'))).flat()];
for (const before of sequences) for (const after of sequences) {
  const paths = matchings(before, after);
  const expected = before.flatMap((_, i) => {
    const positions = paths.map(path => path.find(pair => pair[0] === i)?.[1]);
    return positions[0] !== undefined && positions.every(position => position === positions[0]) ? [pin(positions[0], `take-${i}`)] : [];
  });
  assert.deepEqual(reconcilePicks(before.join(' '), after.join(' '), before.map((_, i) => pin(i))), expected);
}
console.log('All 961 small repeated-token edit pairs match the exhaustive identity oracle');


// Reproduce the accepted take + repeated autocomplete regression through the same
// complete edit operation the component uses, including phrase and pick output.
const blueCompletion: Completion = {
  ...completion, text: 'blue ', prefix: '', context: ['blue'],
  replace: { start: 5, end: 5 }, suggestions: [{ token: 'blue', count: 2 }],
};
const selectedBlue = [pin(0, 'opaque-blue-take')];
assert.deepEqual(recordedWordEdit('blue ', selectedBlue, 'blue', blueCompletion), {
  text: 'blue blue ', picks: selectedBlue,
});
assert.deepEqual(recordedWordEdit('blue ', selectedBlue, 'blue'), {
  text: 'blue blue ', picks: selectedBlue,
});
assert.deepEqual(recordedWordEdit('blue ', selectedBlue, 'blue', undefined, 'second-blue-take'), {
  text: 'blue blue ', picks: [pin(0, 'opaque-blue-take'), pin(1, 'second-blue-take')],
});
const prefixCompletion: Completion = {
  ...blueCompletion, text: 'blue bl', prefix: 'bl', replace: { start: 5, end: 7 },
};
assert.deepEqual(recordedWordEdit('blue bl', [pin(0, 'kept-blue'), pin(1, 'changed-bl')], 'blue', prefixCompletion), {
  text: 'blue blue ', picks: [pin(0, 'kept-blue')],
});
assert.deepEqual(recordedWordEdit('😀 blue bl', [pin(0, 'unicode-blue'), pin(1, 'changed-bl')], 'blue', {
  ...prefixCompletion, text: '😀 blue bl', replace: { start: 8, end: 10 },
}), { text: '😀 blue blue ', picks: [pin(0, 'unicode-blue')] });
assert.equal(recordedWordEdit('blue changed', selectedBlue, 'blue', blueCompletion), undefined);
assert.equal(recordedWordEdit('blue bl', selectedBlue, 'blue', {
  ...prefixCompletion, replace: { start: 6, end: 7 },
}), undefined, 'an offset inside the replaced token cannot certify an unchanged pin');
assert.equal(recordedWordEdit('blue bl', selectedBlue, 'invented', prefixCompletion), undefined);
assert.equal(recordedWordEdit('x'.repeat(999), selectedBlue, 'blue'), undefined);
assert.deepEqual(selectedBlue, [pin(0, 'opaque-blue-take')], 'choice edits never mutate the old picks');
assert.deepEqual(reconcilePicks('blue ', 'blue blue ', selectedBlue), [], 'manual repeated-word insertion stays conservative');
console.log('Known repeated-word append and prefix completion preserve earlier exact picks; stale/invalid/oversized edits are rejected');
