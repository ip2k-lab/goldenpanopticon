import { strict as assert } from 'node:assert';
import { homeHref, homeParams, isHomeHash, readRoute, speakerSidesHref } from './src/routes.ts';
import { transcriptHref, transcriptPageFilters, transcriptQuery } from './src/transcript-state.ts';
assert.deepEqual(readRoute(''), { kind: 'home' });
assert.deepEqual(readRoute('', '?q=hello'), { kind: 'archive' });
assert.deepEqual(readRoute('#screenplay', '?q=hello'), { kind: 'home' });
assert.deepEqual(readRoute('#archive-search'), { kind: 'archive' });
assert.deepEqual(readRoute('#sessions?from=2026-10-01'), { kind: 'home' });
assert.deepEqual(readRoute('#remix'), { kind: 'mememelder' });
assert.deepEqual(readRoute('#mememelder'), { kind: 'mememelder' });
assert.deepEqual(readRoute('#speaker/76561198000000000'), {
  kind: 'speaker',
  speakerId: '76561198000000000',
});
assert.deepEqual(readRoute('#speaker/76561198000000000?demoId=session-one'), {
  kind: 'speaker',
  speakerId: '76561198000000000',
  demoId: 'session-one',
});
assert.deepEqual(readRoute('#speaker/76561198000000000?demoId=a%20b%2Fc'), {
  kind: 'speaker', speakerId: '76561198000000000', demoId: 'a b/c',
});
assert.deepEqual(readRoute('#speaker/76561198000000000?other=1'), { kind: 'speaker', speakerId: '76561198000000000' });
assert.equal(speakerSidesHref('76561198000000000', 'a b/c'), '#speaker/76561198000000000?demoId=a+b%2Fc');
assert.deepEqual(readRoute(speakerSidesHref('76561198000000000', 'a b/c')), { kind: 'speaker', speakerId: '76561198000000000', demoId: 'a b/c' });
for (const hash of ['#speaker/<script>', '#speaker/123', '#transcript?cursor=x', '#speaker/123?demoId=x', '#speaker/76561198000000000?demoId=',
  '#speaker/76561198000000000?demoId=' + 'x'.repeat(201), '#speaker/7656119800000000?demoId=x', '#speaker/76561198000000000x?demoId=x'])
  assert.deepEqual(readRoute(hash), { kind: 'invalid' });
assert.deepEqual(readRoute('#players'), { kind: 'players' });
assert.deepEqual(readRoute('#words/76561198000000001'), { kind: 'words', speakerId: '76561198000000001' });
assert.deepEqual(readRoute('#words/not-an-id'), { kind: 'invalid' });
assert.deepEqual(readRoute('#transcript?demoId=one&view=table&clipId=two'), { kind: 'transcript', filters: { demoId: 'one', view: 'table', clipId: 'two' } });
const filters = {
  demoId: 'synthetic demo / ? #',
  steamId: '76561198000000000',
  token: 'bound/token+',
  cursor: 'next&page',
};
assert.deepEqual(readRoute(transcriptHref(filters)), { kind: 'transcript', filters });
assert.deepEqual(readRoute('#transcript?day=2026-11-15&unknown=ignored'), {
  kind: 'transcript',
  filters: { day: '2026-11-15' },
});
console.log('Archive/profile/transcript route boundaries passed');

const actorLink = {demoId:'demo', highlightSteamId:'76561198000000001'};
assert.deepEqual(readRoute(transcriptHref(actorLink)), {kind:'transcript', filters:actorLink});
assert.equal(transcriptQuery(actorLink).toString(), 'demoId=demo');
assert.equal(transcriptPageFilters(actorLink, 'token', 'next', 'screenplay').highlightSteamId, actorLink.highlightSteamId);

const homeQuery = new URLSearchParams({ from: '2026-11-01T07:00:00.000Z', to: '2026-11-16T08:00:00.000Z', token: 'signed/session+', page: '2' });
for (const section of ['sessions', 'lines'] as const) {
  const hash = homeHref(section, homeQuery);
  assert.equal(isHomeHash(hash), true);
  assert.deepEqual(readRoute(hash, '?q=ignored'), { kind: 'home' });
  assert.equal(homeParams(hash).toString(), homeQuery.toString());
}
assert.deepEqual(readRoute('#lines'), { kind: 'home' });
assert.equal(isHomeHash('#lines-other'), false);
assert.equal(homeParams('#transcript?demoId=synthetic').size, 0);
