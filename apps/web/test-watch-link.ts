import assert from 'node:assert/strict';
import { noteWatchLink, resetWatchLink, showsWatch, watchHref, watchLinkEnabled } from './src/watch-link.ts';

const id = 'ab'.repeat(32); // Synthetic demo sha256.
const same = { demo_id: id, demo_url: `/watch/demo/${id}.dem` };
const cdn = { demo_id: id, demo_url: `https://demos.example.test/${id}.dem` };
assert.equal(watchHref(same), `/watch/?demoUrl=%2Fwatch%2Fdemo%2F${id}.dem`);
assert.equal(watchHref(cdn), `/watch/?demoUrl=${encodeURIComponent(`https://demos.example.test/${id}.dem`)}`);
const live = `https://demos.goldenpanopticon.com/${id}.dem`; // The production base (the deployment tf2-cloud-origin.yml).
assert.equal(watchHref({ demo_id: id, demo_url: live }), `/watch/?demoUrl=${encodeURIComponent(live)}`);
for (const demo_url of [undefined, '', `/watch/demo/${'cd'.repeat(32)}.dem`, `//evil.example.test/${id}.dem`, `http://demos.example.test/${id}.dem`,
  `/watch/../api/${id}.dem`, `javascript:alert(1)//${id}.dem`, `https://demos.example.test/${id}.dem?x=1`, `/api/demos/${id}/file`, 42])
  assert.equal(watchHref({ demo_id: id, demo_url }), undefined, String(demo_url));
assert.equal(watchHref({ demo_id: 'AB'.repeat(32), demo_url: `/watch/demo/${'AB'.repeat(32)}.dem` }), undefined);
const row = { ...same, watchable: true };
assert.equal(showsWatch({ watch_link: true }, row), true);
assert.equal(showsWatch({ watch_link: false }, row), false, 'the flag is off by default on the API');
assert.equal(showsWatch({}, row), false);
assert.equal(showsWatch({ watch_link: true }, { ...same, watchable: false }), false);
assert.equal(showsWatch({ watch_link: true }, { demo_id: id, watchable: true }), false, 'no URL, no link');
assert.equal(showsWatch({ watch_link: 'true' }, row), false);

// The operator's switch for the screenplay's Watch toggle: read from GET /api/sessions, fail closed.
{
  const calls: string[] = [];
  const reply = (body: unknown, ok = true) => async (url: string) => { calls.push(url); return { ok, json: async () => body }; };
  const cases: [string, Parameters<typeof watchLinkEnabled>[1], boolean][] = [
    ['flag on', reply({ sessions: [], watch_link: true }), true],
    ['flag off', reply({ sessions: [], watch_link: false }), false],
    ['field missing', reply({ sessions: [] }), false],
    ['string, not boolean', reply({ watch_link: 'true' }), false],
    ['HTTP error', reply({ watch_link: true }, false), false],
    ['network failure', async (url: string) => { calls.push(url); throw new TypeError('offline'); }, false],
    ['body not JSON', async (url: string) => { calls.push(url); return { ok: true, json: async () => { throw new SyntaxError('html'); } }; }, false],
    ['null body', reply(null), false],
  ];
  for (const [label, fetchImpl, expected] of cases) {
    resetWatchLink(); calls.length = 0;
    assert.equal(await watchLinkEnabled('', fetchImpl), expected, label);
    assert.deepEqual(calls, ['/api/sessions'], `${label}: one bare session-list request, no parameters`);
  }

  // A successful answer is kept for the page; concurrent callers share one request.
  resetWatchLink(); calls.length = 0;
  const on = reply({ watch_link: true });
  assert.deepEqual(await Promise.all([watchLinkEnabled('', on), watchLinkEnabled('', on)]), [true, true]);
  assert.equal(await watchLinkEnabled('', on), true);
  assert.equal(calls.length, 1, 'one request per page load');
  resetWatchLink(); calls.length = 0;
  assert.equal(await watchLinkEnabled('', reply({ watch_link: false })), false);
  assert.equal(await watchLinkEnabled('', reply({ watch_link: true })), false, 'a kept off is not asked again');
  assert.equal(calls.length, 1);

  // A failure is not kept: the next ask tries again.
  resetWatchLink(); calls.length = 0;
  assert.equal(await watchLinkEnabled('', reply({}, false)), false);
  assert.equal(await watchLinkEnabled('', reply({ watch_link: true })), true, 'retried after a failure');
  assert.equal(calls.length, 2);

  // The session list records the switch from its own responses; the screenplay then needs no request.
  resetWatchLink(); calls.length = 0;
  noteWatchLink('', { sessions: [], watch_link: true });
  assert.equal(await watchLinkEnabled('', reply({ watch_link: false })), true);
  noteWatchLink('', { watch_link: false });
  assert.equal(await watchLinkEnabled('', reply({ watch_link: true })), false, 'the latest session list wins');
  noteWatchLink('', { watch_link: 'true' });
  assert.equal(await watchLinkEnabled('', reply({ watch_link: true })), false, 'a non-boolean is not recorded');
  assert.equal(calls.length, 0);
  // Each API base is its own deployment.
  assert.equal(await watchLinkEnabled('https://api.example.test', reply({ watch_link: true })), true);
  assert.deepEqual(calls, ['https://api.example.test/api/sessions']);
  resetWatchLink();
}
console.log('watch link ok');
