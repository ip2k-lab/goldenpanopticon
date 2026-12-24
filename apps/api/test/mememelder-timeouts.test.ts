import { memoryMedia } from './media-fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.js';
import { registerMememelderRoutes } from '../src/mememelder.js';
import { publicError, serverErrorLine } from '../src/error-response.js';
import { HttpError, type Catalog } from '../src/catalog.js';
import { PgRemixCatalog, type RemixCatalog } from '../src/remix-catalog.js';

const steamid = '76561198000000000';
const secret = 'synthetic-test-secret-at-least-32-characters';
function cancelled() {
  return Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
}

test('statement timeouts and connection shedding are transient 503s; other failures keep their status', () => {
  assert.deepEqual(publicError(cancelled()), { status: 503, error: 'The archive is busy. Try again in a few seconds.', retryAfter: 5 });
  assert.equal(publicError(Object.assign(new Error('x'), { code: '53300' })).status, 503);
  assert.deepEqual(publicError(new Error('boom')), { status: 500, error: 'Request failed' });
  assert.deepEqual(publicError(new HttpError(429, 'Remixes busy; retry shortly')), { status: 429, error: 'Remixes busy; retry shortly' });
  assert.deepEqual(publicError(new HttpError(503, 'internal detail')), { status: 503, error: 'Request failed' });
  const line = JSON.parse(serverErrorLine('POST', '/api/mememelder/check', publicError(cancelled()), cancelled()));
  assert.deepEqual(line, { event: 'request_failed', method: 'POST', route: '/api/mememelder/check', status: 503, error: 'Error', sqlstate: '57014' });
});

function server(words: RemixCatalog['words']) {
  const remix: RemixCatalog = {
    policyEpoch: async () => '0',
    snapshot: async () => ({ snapshot_id: '1', expires_at: null } as never),
    speakerHandle: async () => null,
    speakers: async () => [],
    words,
    occurrences: async () => [],
    selectedWords: async () => [],
    current: async () => [],
  };
  const app = buildServer({ policy: async () => '0', snapshot: async () => undefined } as unknown as Catalog, memoryMedia(), secret);
  registerMememelderRoutes(app, remix, memoryMedia(), secret);
  return app;
}

test('a timed-out word lookup answers 503 with Retry-After on check and generate, and frees the generate slot', async (t) => {
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => errors.push(line));
  let fail = true;
  const app = server(async () => { if (fail) throw cancelled(); return []; });
  const body = { steamid, text: 'the' };
  for (const url of ['/api/mememelder/check', '/api/mememelder']) {
    const response = await app.inject({ method: 'POST', url, payload: body });
    assert.equal(response.statusCode, 503, url);
    assert.equal(response.headers['retry-after'], '5');
    assert.equal(response.json().error, 'The archive is busy. Try again in a few seconds.');
  }
  assert.equal(errors.length, 2);
  assert(errors.every((line) => JSON.parse(line).sqlstate === '57014' && !line.includes(steamid)));
  // The failed generate released its per-client slot, so the next one is not 429.
  fail = false;
  const next = await app.inject({ method: 'POST', url: '/api/mememelder', payload: body });
  assert.equal(next.statusCode, 422);
  await app.close();
});

test('speaker word lookups read serve.words per speaker clip, never joined to serve.clips', async () => {
  const sql: string[] = [];
  const catalog = new PgRemixCatalog({ query: async (text: string) => { sql.push(text); return { rows: [] }; } } as never,
    { current: async () => '0' } as never);
  await catalog.words('1', steamid, ['the'], false);
  await catalog.words('1', steamid, ['the'], true);
  await catalog.occurrences('1', steamid, 'the', 21);
  await catalog.selectedWords('1', steamid, [{ clip_id: 'c', word_index: 0, word: 'the' }]);
  assert.equal(sql.length, 4);
  for (const text of sql) {
    assert.match(text, /speaker_clips AS MATERIALIZED \(\s*SELECT c\.snapshot_id,c\.clip_id,/);
    assert.match(text, /FROM speaker_clips c CROSS JOIN LATERAL \(\s*SELECT w\.\* FROM serve\.words w WHERE w\.snapshot_id=c\.snapshot_id AND w\.clip_id=c\.clip_id OFFSET 0\) w/);
    assert.doesNotMatch(text, /JOIN serve\.clips/);
    assert.equal(text.match(/FROM serve\.words/g)?.length, 1);
  }
  // Paths that served ambiguous clip IDs before keep doing so; take paths still refuse them.
  assert.doesNotMatch(sql[0], /other\.clip_id/);
  for (const text of sql.slice(1)) assert.match(text, /1=\(SELECT count\(\*\) FROM serve\.clips other WHERE other\.snapshot_id=c\.snapshot_id AND other\.clip_id=c\.clip_id\)/);
  assert.match(sql[3], /c\.clip_id=ANY\(\$3::text\[\]\)/);
});
