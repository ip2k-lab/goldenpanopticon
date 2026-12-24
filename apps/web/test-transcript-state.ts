import assert from 'node:assert/strict';
import {
  estimatedSpeechUtc,
  exactSeconds,
  inclusiveRange,
  timeLabel,
  transcriptHref,
  transcriptQuery,
  transcriptPageFilters,
  wordKey,
} from './src/transcript-state.ts';
const word = {
  word_index: 0,
  text: 'synthetic',
  start_sample: 2205,
  end_sample: 4410,
  sample_rate: 22050,
  playable: true,
  boundary_status: 'exact',
  start_seconds: 999,
};
assert.equal(exactSeconds(word), 0.1, 'seek uses sample index/rate rather than display timestamps');
assert.equal(exactSeconds({ ...word, playable: false }), null);
assert.equal(exactSeconds({ ...word, boundary_status: 'unaligned' }), null);
assert.equal(exactSeconds({ ...word, end_sample: 0 }), null);
assert.equal(exactSeconds({ ...word, start_sample: null }), null);
assert.equal(exactSeconds({ ...word, sample_rate: 0 }), null);
assert.equal(timeLabel(65001), '1:05');
assert.equal(timeLabel(null), 'Time unknown');
assert.equal(timeLabel('55200'), '0:55');
assert.equal(timeLabel(''), 'Time unknown');
assert.equal(
  transcriptHref({ demoId: 'demo /a', cursor: 'signed+token' }),
  '#transcript?demoId=demo+%2Fa&cursor=signed%2Btoken',
);
const words = [
  { clip_id: 'one', word_index: 0, text: 'alpha' },
  { clip_id: 'one', word_index: 1, text: 'beta' },
  { clip_id: 'two', word_index: 0, text: 'gamma' },
];
assert.deepEqual(inclusiveRange(words, wordKey('two', 0), wordKey('one', 1)), words.slice(1));
assert.deepEqual(inclusiveRange(words, 'missing', wordKey('one', 1)), []);
console.log('Transcript state checks passed');

await import('./test-screenplay-state.ts');

const listingBasis = 'source.session_at_listing';
assert.equal(estimatedSpeechUtc('2026-10-18T23:59:45Z', listingBasis, '55200'), '2026-10-19T00:00:40.200Z');
assert.equal(estimatedSpeechUtc('2026-11-14T23:30:00-08:00', listingBasis, 0), '2026-11-15T07:30:00.000Z');
for (const offset of [null, -1, '', 'invalid', Number.MAX_VALUE]) assert.equal(estimatedSpeechUtc('2026-01-01T00:00:00Z', listingBasis, offset), null);
assert.equal(estimatedSpeechUtc(null, listingBasis, 0), null);
assert.equal(estimatedSpeechUtc('2026-01-01T00:00:00Z', undefined, 0), null);
assert.equal(estimatedSpeechUtc('2026-01-01T00:00:00', listingBasis, 0), null);

const locatedFilters = {demoId:'synthetic',clipId:'clip#150',view:'table' as const};
assert.ok(transcriptHref(locatedFilters).includes('clipId=clip%23150'));
assert.equal(transcriptQuery(locatedFilters).has('view'),false);
assert.equal(transcriptQuery(locatedFilters).get('clipId'),'clip#150');
assert.deepEqual(transcriptPageFilters(locatedFilters,'signed','next','table'),{demoId:'synthetic',view:'table',token:'signed',cursor:'next'});
