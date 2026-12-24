import assert from 'node:assert/strict';
import { castSections, fetchScreenplayCredits, screenplayTitle, type ScreenplayCredits } from './src/screenplay-credits.ts';

const credits: ScreenplayCredits = {
  snapshot: '42', demo_id: 'synthetic-demo', map: 'cp_MiXeD_Ω',
  recorded_at: '2026-01-02T00:05:00Z', order_by: 'first_seen',
  cast: [{ steam_id: 'synthetic-player', name: '雪 Ω 😀', classes: ['Scout', 'Medic'] }],
};
const unknown = credits.cast[0];
const speaking = { ...unknown, has_voice: true };
const quiet = { ...unknown, has_voice: false };
assert.deepEqual(castSections([quiet, speaking, unknown]), [
  { heading: '', members: [speaking, unknown] }, { heading: 'NON-SPEAKING ROLES', members: [quiet] },
]);
assert.deepEqual(castSections([quiet]), [{ heading: 'NON-SPEAKING ROLES', members: [quiet] }]);
assert.deepEqual(castSections([speaking]), [{ heading: '', members: [speaking] }]);
assert.deepEqual(castSections([]), []);
const originalZone = process.env.TZ;
try {
  process.env.TZ = 'UTC';
  assert.equal(screenplayTitle(credits), 'cp_MiXeD_Ω\n02 JAN 2026 00:05');
  assert.equal(screenplayTitle({ ...credits, map: 'pl_borax_final' }), 'pl_borax_final\n02 JAN 2026 00:05');
  assert.equal(screenplayTitle({ ...credits, map: null }), 'MAP UNKNOWN\n02 JAN 2026 00:05');
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(screenplayTitle(credits), 'cp_MiXeD_Ω\n01 JAN 2026 16:05');
  process.env.TZ = 'Asia/Tokyo';
  assert.equal(screenplayTitle(credits), 'cp_MiXeD_Ω\n02 JAN 2026 09:05');
  assert.equal(screenplayTitle({ ...credits, recorded_at: null, map: null }), 'MAP UNKNOWN\nRECORDING TIME UNKNOWN');
  assert.equal(screenplayTitle({ ...credits, recorded_at: 'invalid' }), 'cp_MiXeD_Ω\nRECORDING TIME UNKNOWN');
} finally {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
}
const originalFetch = globalThis.fetch;
const controller = new AbortController();
const token = 'signed +&/?';
try {
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.synthetic.invalid');
    assert.equal(url.pathname, '/api/screenplay/credits');
    assert.deepEqual([...url.searchParams], [['token', token]]);
    assert.equal(init?.signal, controller.signal);
    assert.equal(init?.cache, 'no-store');
    return Response.json(credits);
  };
  assert.deepEqual(await fetchScreenplayCredits(token, '42', 'https://api.synthetic.invalid', controller.signal), credits);
  assert.equal(calls, 1);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(fetchScreenplayCredits(token, '42', '', aborted.signal), { name: 'AbortError' });
  assert.equal(calls, 1, 'pre-aborted requests never fetch');
  for (const status of [400, 403, 404, 410, 429, 500]) {
    calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({ error: 'private response detail' }, { status }); };
    await assert.rejects(fetchScreenplayCredits(token, '42', '', controller.signal), error =>
      error instanceof Error && !error.message.includes('private'));
    assert.equal(calls, 1, 'no current snapshot fallback or automatic retries');
  }
  for (const value of [null, {}, { ...credits, snapshot: '43' }, { ...credits, cast: [{}] },
    { ...credits, recorded_at: 123 }, { ...credits, map: {} }, { ...credits, cast: [{ ...credits.cast[0], classes: [3] }] }]) {
    globalThis.fetch = async () => Response.json(value);
    await assert.rejects(fetchScreenplayCredits(token, '42', '', controller.signal));
  }
  const lateAbort = new AbortController();
  globalThis.fetch = async () => ({ ok: true, json: async () => { lateAbort.abort(); return credits; } } as Response);
  await assert.rejects(fetchScreenplayCredits(token, '42', '', lateAbort.signal), { name: 'AbortError' });
} finally { globalThis.fetch = originalFetch; }
console.log('Screenplay credits: local titles, signed snapshot binding, validation and abort checks passed.');
