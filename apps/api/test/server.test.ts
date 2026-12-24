import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.js';
import { predicate, tokens, type Catalog, type Clip, type Filters, type NewestKey } from '../src/catalog.js';
import { byteRange } from '../src/media.js';
import { memoryMedia, sha256 } from './media-fixture.js';
import { ServingAuthority } from '../src/serving-authority.js';
const secret = 'synthetic-test-secret-at-least-32-characters';
const AUDIO = Buffer.alloc(48);
const AUDIO_SHA = sha256(AUDIO);
function fixture(): { catalog: Catalog; rows: Clip[]; expire: () => void } {
  let expired = false;
  const rows = Array.from({ length: 105 }, (_, i) => ({
    clip_id: 'clip_' + String(i).padStart(3, '0'),
    speaker_name: '<img src=x onerror=alert(1)>',
    steam_id: '76561198000000000',
    recorded_at: null,
    round_time_ms: 1000,
    transcript: 'synthetic medic call',
    audio_path: 'synthetic.wav',
    duration_ms: 100,
    audio_bytes: 48,
    audio_sha256: AUDIO_SHA,
    demo_id: 'demo',
    map: 'cp_synthetic',
    round_number: 1,
    demo_time_ms: 1000,
    identity_state: 'verified',
    quality: 'synthetic',
  }));
  const select = (after: string, ids?: string[]) =>
    rows.filter((r) => r.clip_id > after && (!ids || ids.includes(r.clip_id)));
  return {
    rows,
    expire: () => {
      expired = true;
    },
    catalog: {
      policy: async () => '0',
      snapshot: async () =>
        expired
          ? undefined
          : {
              snapshot_id: '1',
              expires_at: new Date(Date.now() + 3600000).toISOString(),
            },
      search: async (_s, _f, a, l, ids) => select(a, ids).slice(0, l),
      summary: async (_s, _f, ids) => ({
        count: select('', ids).length,
        bytes: select('', ids).length * 48,
      }),
    },
  };
}
test('parameter binding and literal speaker wildcards', () => {
  const hostile = "'; DROP TABLE clips; --";
  const p = predicate('1', {
    q: hostile,
    speaker: '100%_medic',
    steamId: '76561198000000000',
    roundFrom: 0,
  });
  assert(!p.text.includes(hostile));
  assert.equal(p.values[1], hostile);
  assert.equal(p.values[2], '%100\\%\\_medic%');
  assert(p.text.includes('round_time_ms >= $5'));
});
test('shared authority preserves signed range, HEAD and selected ZIP delivery', async () => {
  const media = memoryMedia([AUDIO]);
  const authority = new ServingAuthority(async () => ({
    visibility: 'sealed', databaseNow: 1000, freshUntil: 61_000,
  }));
  const base = fixture().catalog;
  const app = buildServer({ ...base, policy: () => authority.current() }, media, secret, authority);
  try {
    const token = (await app.inject('/api/search?limit=2')).json().token;
    const url = '/api/clips/clip_000/audio?' + new URLSearchParams({ token });
    const range = await app.inject({ url, headers: { range: 'bytes=2-7' } });
    assert.equal(range.statusCode, 206);
    assert.equal(range.rawPayload.length, 6);
    assert.equal(range.headers['content-range'], 'bytes 2-7/48');
    const head = await app.inject({ method: 'HEAD', url });
    assert.equal(head.statusCode, 200);
    assert.equal(head.rawPayload.length, 0);
    const zip = await app.inject({ method: 'POST', url: '/api/export',
      payload: { token, mode: 'selected', ids: ['clip_001'] } });
    assert.equal(zip.statusCode, 200);
    assert(zip.rawPayload.includes(Buffer.from('clips/1/clip_001.wav')));
  } finally { await app.close(); }
});
test('range forms reject invalid and multi ranges', () => {
  assert.deepEqual(byteRange('bytes=-4', 48), { start: 44, end: 47 });
  assert.deepEqual(byteRange('bytes=2-7', 48), { start: 2, end: 7 });
  assert.throws(() => byteRange('bytes=48-', 48));
  assert.throws(() => byteRange('bytes=0-2,3-4', 48));
  assert.throws(() => byteRange('bytes=-0', 48));
});
test('search, signed pagination, ranges, selected ZIP, rejected all mode and expiry', async () => {
  const media = memoryMedia([AUDIO]);
  const { catalog, expire } = fixture();
  const app = buildServer(catalog, media, secret);
  try {
    assert.equal((await app.inject('/api/search')).json().clips.length, 100);
    const response = await app.inject('/api/search?limit=2');
    assert.equal(response.statusCode, 200);
    const first = response.json();
    assert.equal(first.count, 105);
    assert.equal(first.clips.length, 2);
    assert(!('audio_path' in first.clips[0]));
    const second = (
      await app.inject(
        '/api/search?' +
          new URLSearchParams({
            token: first.token,
            cursor: first.next,
            limit: '2',
          }),
      )
    ).json();
    assert.equal(second.clips[0].clip_id, 'clip_002');
    assert.equal((await app.inject('/api/search?surprise=1')).statusCode, 400);
    const malformed = new URLSearchParams({ token: 'x.' + 'é'.repeat(43) });
    assert.equal((await app.inject('/api/search?' + malformed)).statusCode, 400);
    assert.equal((await app.inject('/api/search?token=' + first.token + 'x')).statusCode, 400);
    const range = await app.inject({
      url: '/api/clips/clip_000/audio?' + new URLSearchParams({ token: first.token }),
      headers: { range: 'bytes=2-7' },
    });
    assert.equal(range.statusCode, 206);
    assert.equal(range.rawPayload.length, 6);
    assert.equal(range.headers['content-range'], 'bytes 2-7/48');
    const selected = await app.inject({
      method: 'POST',
      url: '/api/export',
      payload: {
        token: first.token,
        mode: 'selected',
        ids: ['clip_001', 'clip_003'],
      },
    });
    assert.equal(selected.statusCode, 200);
    assert(selected.rawPayload.includes(Buffer.from('clips/1/clip_001.wav')));
    assert(!selected.rawPayload.includes(Buffer.from('clips/1/clip_002.wav')));
    const all = await app.inject({
      method: 'POST',
      url: '/api/export',
      payload: { token: first.token, mode: 'all' },
    });
    assert.equal(all.statusCode, 400);
    const form = await app.inject({
      method: 'POST',
      url: '/api/export-form',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        token: first.token,
        mode: 'selected',
        ids: 'clip_001',
      }).toString(),
    });
    assert.equal(form.statusCode, 200);
    // An oversized old client request is rejected before eligibility queries.
    const longIds = Array.from({ length: 1000 }, (_, i) => String(i).padStart(200, 'x'));
    const longForm = await app.inject({
      method: 'POST',
      url: '/api/export-form',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        token: first.token,
        mode: 'selected',
        ids: longIds.join(','),
      }).toString(),
    });
    assert.equal(longForm.statusCode, 413);
    expire();
    assert.equal((await app.inject('/api/search?token=' + first.token)).statusCode, 410);
  } finally {
    await app.close();
  }
});
test('signed tokens cannot be changed', () => {
  const t = tokens(secret);
  assert.deepEqual(t.read(t.sign({ snapshot: '1' })), { snapshot: '1' });
  assert.throws(() => t.read('bad.invalid'));
});
test('unpublished archive returns friendly empty state', async () => {
  const app = buildServer(
    {
      policy: async () => '0',
      snapshot: async () => undefined,
      search: async () => [],
      summary: async () => ({ count: 0, bytes: 0 }),
    },
    memoryMedia(),
    secret,
  );
  try {
    const response = await app.inject('/api/search');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, 'empty');
    assert.deepEqual(response.json().clips, []);
  } finally {
    await app.close();
  }
});
test('admin policy changes invalidate active and old tokens; new search uses current visibility', async () => {
  let epoch = '0';
  const f = fixture();
  const catalog: Catalog = {
    ...f.catalog,
    policy: async () => epoch,
    search: async (s, q, a, l, ids) => (epoch === '0' ? f.catalog.search(s, q, a, l, ids) : []),
    summary: async (s, q, ids) =>
      epoch === '0' ? f.catalog.summary(s, q, ids) : { count: 0, bytes: 0 },
  };
  const app = buildServer(catalog, memoryMedia(), secret);
  try {
    const old = (await app.inject('/api/search')).json();
    epoch = '7';
    assert.equal((await app.inject('/api/search?token=' + old.token)).statusCode, 409);
    assert.equal(
      (await app.inject('/api/clips/clip_000/audio?token=' + old.token)).statusCode,
      409,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/export',
          payload: { token: old.token, mode: 'selected', ids: ['clip_000'] },
        })
      ).statusCode,
      409,
    );
    const current = (await app.inject('/api/search')).json();
    assert.equal(current.count, 0);
    assert(current.token);
    assert.equal((await app.inject('/api/search?token=' + current.token)).statusCode, 200);
  } finally {
    await app.close();
  }
});
test('policy change at streamed ZIP member boundary aborts instead of completing archive', async () => {
  let epoch = '0';
  let exporting = false;
  let reads = 0;
  const f = fixture();
  const media = memoryMedia([AUDIO]);
  const catalog: Catalog = {
    ...f.catalog,
    policy: async () => {
      if (exporting && ++reads >= 4) epoch = '1';
      return epoch;
    },
  };
  const app = buildServer(catalog, media, secret);
  try {
    const search = (await app.inject('/api/search')).json();
    exporting = true;
    const response = await app
      .inject({
        method: 'POST',
        url: '/api/export',
        payload: {
          token: search.token,
          mode: 'selected',
          ids: ['clip_000', 'clip_001'],
        },
      })
      .catch(() => undefined);
    if (response) {
      assert.equal(response.statusCode, 200);
      assert(
        response.rawPayload.includes(Buffer.from('clips/1/clip_000.wav')),
        'First member began before policy changed',
      );
      assert(
        !response.rawPayload.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])),
        'No successful ZIP central directory after policy change',
      );
      assert(
        !response.rawPayload.includes(Buffer.from('clips/1/clip_001.wav')),
        'No next member delivered',
      );
    }
  } finally {
    await app.close();
  }
});
test('long immutable revision clip IDs route for real 137-character IDs', async () => {
  const f = fixture();
  const id = 'a'.repeat(64) + '_' + 'b'.repeat(64) + '_0000001';
  assert.equal(id.length, 137);
  f.rows[0].clip_id = id;
  const media = memoryMedia([AUDIO]);
  const app = buildServer(f.catalog, media, secret);
  try {
    const search = (await app.inject('/api/search')).json();
    const response = await app.inject({
      method: 'HEAD',
      url: '/api/clips/' + id + '/audio?token=' + search.token,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-length'], '48');
  } finally {
    await app.close();
  }
});

test('all modes and empty or oversized selections reject before any catalog access', async () => {
  let reads = 0;
  const f = fixture();
  const app = buildServer(
    {
      ...f.catalog,
      policy: async () => {
        reads++;
        return '0';
      },
    },
    memoryMedia(),
    secret,
  );
  try {
    for (const payload of [
      { token: 'invalid', mode: 'all' },
      { token: '', mode: 'selected', ids: ['clip_001'] },
      { token: ' ', mode: 'selected', ids: ['clip_001'] },
      { token: 'invalid', mode: 'selected', ids: ['clip_001', 'clip_001'] },
      { token: 'invalid', mode: 'selected', ids: [] },
      { token: 'invalid', mode: 'selected', ids: Array(101).fill('clip_001') },
      { token: 'invalid', mode: 'selected' },
    ])
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/export', payload })).statusCode,
        400,
      );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/export-form',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: 'token=invalid&mode=all&ids=',
        })
      ).statusCode,
      400,
    );
    assert.equal(reads, 0);
  } finally {
    await app.close();
  }
});
test('selected export caps bytes and allows sixty single packs per minute', async () => {
  const f = fixture();
  f.rows[1]!.audio_bytes = 128 * 1024 * 1024 + 1;
  const app = buildServer(f.catalog, memoryMedia(), secret);
  try {
    const { token } = (await app.inject('/api/search')).json();
    for (let i = 0; i < 60; i++)
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: '/api/export',
            payload: { token, mode: 'selected', ids: ['clip_001'] },
          })
        ).statusCode,
        413,
      );
    const response = await app.inject({
      method: 'POST',
      url: '/api/export',
      payload: { token, mode: 'selected', ids: ['clip_001'] },
    });
    assert.equal(response.statusCode, 429);
    assert(Number(response.headers['retry-after']) > 0 && Number(response.headers['retry-after']) <= 60);
  } finally {
    await app.close();
  }
});

for (const reusable of [false, true]) test(`Cart packs exact retained snapshots (preflight reuse=${reusable})`, async () => {
  const f = fixture();
  // Each snapshot's copy of a clip is different audio, so its hash differs too.
  const audioFor = (snapshot: string) => Buffer.alloc(48, Number(snapshot));
  const shaFor = (snapshot: string) => sha256(audioFor(snapshot));
  let excluded = false;
  const seen: { snapshot: string; ids: string[] }[] = [];
  const streamed: string[] = [];
  const retainedSnapshots: string[] = [];
  const catalog: Catalog = {
    ...f.catalog,
    reusableExportSelection: reusable,
    snapshot: async (id) => {
      if (id) retainedSnapshots.push(id);
      return id === '9'
        ? undefined
        : {
            snapshot_id: id ?? '2',
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          };
    },
    retainedClip: async (snapshot, filters, id) => {
      streamed.push(snapshot + ':' + id);
      assert.deepEqual(filters, {});
      const [row] = await f.catalog.search(snapshot, filters, '', 1, [id]);
      return row && { ...row, audio_sha256: shaFor(snapshot) };
    },
    search: async (s, filters, after, limit, ids) => {
      assert(ids?.length, 'Every export query must have explicit IDs');
      assert.deepEqual(filters, {});
      assert.equal(limit, ids.length);
      seen.push({ snapshot: s, ids });
      const rows = await f.catalog.search(s, filters, after, limit, ids);
      return rows.filter((row) => !excluded || row.clip_id !== 'clip_001')
        .map((row) => ({ ...row, audio_sha256: shaFor(s) }));
    },
  };
  const media = memoryMedia(['1', '2'].map(audioFor));
  const app = buildServer(catalog, media, secret);
  try {
    const items = [
      { snapshot: '1', clip_id: 'clip_003' },
      { snapshot: '2', clip_id: 'clip_003' },
      { snapshot: '1', clip_id: 'clip_001' },
    ];
    const response = await app.inject({
      method: 'POST',
      url: '/api/cart/export',
      payload: { items },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(seen, [
      { snapshot: '1', ids: ['clip_003', 'clip_001'] },
      { snapshot: '2', ids: ['clip_003'] },
    ]);
    assert.deepEqual(streamed, reusable ? [] : items.map((item) => item.snapshot + ':' + item.clip_id));
    // Preparation and manifest check both snapshots. Each post-WAV metadata check
    // verifies its snapshot again. Each pre-WAV check is inside retainedClip.
    assert.deepEqual(retainedSnapshots, reusable ? ['1','2'] : ['1','2', '1','2', '1','2','1', '1','2']);
    for (const snapshot of ['1','2'])
      assert(response.rawPayload.includes(Buffer.from(`"audio_sha256":"${shaFor(snapshot)}"`)),
        'metadata retains the exact historical hash for the same clip ID');
    let offset = 0;
    for (const { snapshot, clip_id } of items) {
      const entry = response.rawPayload.indexOf(Buffer.from(`clips/${snapshot}/${clip_id}.wav`), offset);
      assert(entry >= offset, 'ZIP members follow the selection order');
      offset = entry + 1;
    }
    const witness = response.headers['x-cart-witness'];
    assert.equal(typeof witness, 'string');
    assert.equal((await app.inject('/api/cart/witness?' + new URLSearchParams({ token: String(witness) }))).statusCode, 200);
    excluded = true;
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/cart/export',
          payload: { items },
        })
      ).statusCode,
      409,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/cart/export',
          payload: { items: [{ snapshot: '9', clip_id: 'clip_001' }] },
        })
      ).statusCode,
      410,
    );
  } finally {
    await app.close();
  }
});
test('Cart rejects query expansion, token/all mode and malformed references before catalog reads', async () => {
  let reads = 0;
  const f = fixture();
  const app = buildServer(
    {
      ...f.catalog,
      policy: async () => {
        reads++;
        return '0';
      },
      snapshot: async () => {
        reads++;
        return undefined;
      },
    },
    memoryMedia(),
    secret,
  );
  try {
    for (const payload of [
      { mode: 'all' },
      { items: [] },
      { items: [{ snapshot: '1', clip_id: 'clip_001' }], query: {} },
      { items: [{ snapshot: '1', clip_id: '../x' }] },
      { items: [{ snapshot: '9999999999999999999', clip_id: 'clip_001' }] },
      { items: Array(101).fill({ snapshot: '1', clip_id: 'clip_001' }) },
    ])
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/cart/export', payload })).statusCode,
        400,
      );
    assert.equal(reads, 0);
  } finally {
    await app.close();
  }
});

test('maximum 100 explicit recordings succeeds without including unselected matches', async () => {
  const f = fixture();
  const media = memoryMedia([AUDIO]);
  const app = buildServer(f.catalog, media, secret);
  try {
    const items = f.rows.slice(0, 100).map((row) => ({ snapshot: '1', clip_id: row.clip_id }));
    const result = await app.inject({
      method: 'POST',
      url: '/api/cart/export',
      payload: { items },
    });
    assert.equal(result.statusCode, 200);
    assert(result.rawPayload.includes(Buffer.from('clips/1/clip_099.wav')));
    assert(!result.rawPayload.includes(Buffer.from('clips/1/clip_100.wav')));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/cart/export',
          payload: { items: [...items, { snapshot: '1', clip_id: 'clip_100' }] },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/cart/export',
          payload: { items: [items[0], items[0]] },
        })
      ).statusCode,
      400,
    );
  } finally {
    await app.close();
  }
});
test('preparation reserves shared concurrency before catalog awaits and releases failed slots', async () => {
  const f = fixture();
  let entered = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const app = buildServer(
    {
      ...f.catalog,
      policy: async () => {
        entered++;
        await gate;
        return '0';
      },
    },
    memoryMedia(),
    secret,
  );
  const payload = { items: [{ snapshot: '1', clip_id: 'missing' }] };
  await app.ready();
  const first = app.inject({
    method: 'POST',
    url: '/api/cart/export',
    payload,
    remoteAddress: '127.0.0.2',
  });
  const second = app.inject({
    method: 'POST',
    url: '/api/cart/export',
    payload,
    remoteAddress: '127.0.0.3',
  });
  try {
    for (let i = 0; i < 100 && entered < 2; i++) await new Promise((r) => setTimeout(r, 1));
    assert.equal(entered, 2);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/export',
          payload: { token: 'invalid', mode: 'selected', ids: ['missing'] },
          remoteAddress: '127.0.0.2',
        })
      ).statusCode,
      429,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/cart/export',
          payload,
          remoteAddress: '127.0.0.4',
        })
      ).statusCode,
      429,
    );
    assert.equal(entered, 2);
    open();
    assert.equal((await first).statusCode, 409);
    assert.equal((await second).statusCode, 409);
    const recovered = await app.inject({
      method: 'POST', url: '/api/cart/export', payload, remoteAddress: '127.0.0.4',
    });
    assert.equal(recovered.statusCode, 409);
    assert.equal(recovered.headers['x-ratelimit-remaining'], '59',
      'The previous concurrency refusal must not consume rate quota');
  } finally {
    open();
    await first;
    await second;
    await app.close();
  }
});

test('real HTTP policy withdrawal truncates an in-flight selected pack and releases admission', async () => {
  const f = fixture();
  let epoch = '0';
  // Larger than loopback socket buffering (several MiB on Linux), so member 1 cannot finish
  // before the client reads its first chunk and flips the policy.
  const large = Buffer.alloc(24 * 1024 * 1024);
  for (const row of [f.rows[0]!, f.rows[1]!]) Object.assign(row, { audio_bytes: large.length, audio_sha256: sha256(large) });
  const media = memoryMedia([large]);
  let selectionReads = 0;
  const app = buildServer({ ...f.catalog, reusableExportSelection: true,
    policy: async () => epoch,
    search: async (...args) => { selectionReads++; return f.catalog.search(...args); },
    retainedClip: async () => { throw new Error('Preflight selection must be reused'); },
  }, media, secret);
  try {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const payload = {
      items: [
        { snapshot: '1', clip_id: 'clip_000' },
        { snapshot: '1', clip_id: 'clip_001' },
      ],
    };
    const response = await fetch(address + '/api/cart/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
    assert.equal(selectionReads, 1, 'one preflight read covers the full selected pack');
    const reader = response.body!.getReader();
    const pieces: Uint8Array[] = [];
    const first = await reader.read();
    assert(first.value?.length);
    pieces.push(first.value!);
    epoch = '1';
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        pieces.push(next.value);
      }
    } catch {
      /* expected terminated stream */
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(pieces);
    assert(bytes.includes(Buffer.from('clips/1/clip_000.wav')));
    assert(!bytes.includes(Buffer.from('clips/1/clip_001.wav')));
    assert(
      !bytes.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])),
      'No completed central directory',
    );
    await new Promise((r) => setImmediate(r));
    const recovery = await fetch(address + '/api/cart/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ snapshot: '1', clip_id: 'missing' }] }),
    });
    assert.equal(recovery.status, 409, 'Failed stream released its admission slot');
    await recovery.arrayBuffer();
  } finally {
    await app.close();
  }
});

test('Cart audio streams retained clips without export quota and rejects excluded, expired or changed policy', async () => {
  const { catalog, expire, rows } = fixture();
  const audio = Buffer.alloc(48, 7);
  for (const row of rows) row.audio_sha256 = sha256(audio);
  const media = memoryMedia([audio]);
  let epoch = '0';
  let excluded = false;
  let changeDuringLookup = false;
  const originalSearch = catalog.search;
  catalog.policy = async () => epoch;
  catalog.search = async (...args) => {
    const rows = await originalSearch(...args);
    if (changeDuringLookup) epoch = '1';
    return excluded ? [] : rows;
  };
  const app = buildServer(catalog, media, secret);
  try {
    const url = '/api/cart/clips/clip_000/audio?snapshot=1';
    const full = await app.inject(url);
    assert.equal(full.statusCode, 200);
    assert.equal(full.rawPayload.length, 48);
    assert.match(String(full.headers['content-type']), /^audio\/wav/);
    const range = await app.inject({url, headers: {range:'bytes=2-7'}});
    assert.equal(range.statusCode, 206);
    assert.equal(range.rawPayload.length, 6);
    assert.equal((await app.inject('/api/cart/clips/clip_000/audio?snapshot=9223372036854775808')).statusCode, 400);
    assert.equal((await app.inject('/api/cart/clips/clip_000/audio?snapshot=1&token=x')).statusCode, 400);
    excluded = true;
    assert.equal((await app.inject(url)).statusCode, 404);
    excluded = false;
    changeDuringLookup = true;
    assert.equal((await app.inject(url)).statusCode, 409);
    changeDuringLookup = false;
    expire();
    assert.equal((await app.inject(url)).statusCode, 410);
  } finally { await app.close(); }
});

test('50-line search pages traverse every signed result and replay previous boundaries', async () => {
  const { catalog, rows } = fixture();
  const app = buildServer(catalog, memoryMedia(), secret);
  try {
    const query = new URLSearchParams({ limit: '50', from: '2026-11-01T07:00:00.000Z', to: '2026-11-16T08:00:00.000Z' });
    const firstResponse = await app.inject('/api/search?' + query);
    assert.equal(firstResponse.statusCode, 200);
    const first = firstResponse.json();
    const bound = tokens(secret).read<{ filters: unknown }>(first.token);
    assert.deepEqual(bound.filters, { from: query.get('from'), to: query.get('to') });
    const pages = [first];
    const cursors = [''];
    while (pages.at(-1)!.next) {
      assert.ok(pages.length < 4, 'paging must terminate');
      cursors.push(pages.at(-1)!.next);
      const response = await app.inject('/api/search?' + new URLSearchParams({ token: first.token, cursor: cursors.at(-1)!, limit: '50' }));
      assert.equal(response.statusCode, 200);
      pages.push(response.json());
    }
    assert.deepEqual(pages.map(p => p.clips.length), [50, 50, 5]);
    assert.deepEqual(pages.flatMap(p => p.clips.map((c: Clip) => c.clip_id)), rows.map(c => c.clip_id));
    for (let i = pages.length - 1; i >= 0; i--) {
      const response = await app.inject('/api/search?' + new URLSearchParams({ token: first.token, cursor: cursors[i]!, limit: '50' }));
      assert.deepEqual(response.json().clips, pages[i]!.clips);
    }
  } finally { await app.close(); }
});


test('proxy quota identity trusts only the immediate local proxy, never a direct client or left XFF', async () => {
  const app = buildServer(fixture().catalog, memoryMedia(), secret);
  app.get('/test-client-key', async (req) => ({ ip: req.ip }));
  try {
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const r = await app.inject({ url: '/test-client-key', remoteAddress: peer,
        headers: { 'x-forwarded-for': '198.51.100.8, 203.0.113.4' } });
      assert.equal(r.json().ip, '203.0.113.4');
    }
    for (const peer of ['192.0.2.9', '127.0.0.2']) {
      const r = await app.inject({ url: '/test-client-key', remoteAddress: peer,
        headers: { 'x-forwarded-for': '198.51.100.8' } });
      assert.equal(r.json().ip, peer);
    }
  } finally { await app.close(); }
});

test('single and bulk budgets are separate, aliases share them, and proxy clients do not share quota', async () => {
  const f = fixture();
  f.rows[0]!.audio_bytes = 128 * 1024 * 1024 + 1;
  const app = buildServer(f.catalog, memoryMedia(), secret);
  try {
    const { token } = (await app.inject('/api/search')).json();
    const one = { token, mode: 'selected', ids: ['clip_000'] };
    const cart = { items: [{ snapshot: '1', clip_id: 'clip_000' }] };
    const send = (url: string, payload: object, ip = '203.0.113.4') => app.inject({
      method: 'POST', url, payload, remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.8, ' + ip },
    });
    for (let i = 0; i < 60; i++) {
      const r = await send(i % 2 ? '/api/cart/export' : '/api/export', i % 2 ? cart : one);
      assert.equal(r.statusCode, 413);
      assert.equal(r.headers['x-ratelimit-limit'], '60');
    }
    assert.equal((await send('/api/export', one)).statusCode, 429);
    assert.equal((await app.inject({ method: 'POST', url: '/api/export-form',
      remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.4',
        'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ token, mode: 'selected', ids: 'clip_000' }).toString(),
    })).statusCode, 429);
    // Different actual clients behind Caddy get independent budgets.
    assert.equal((await send('/api/export', one, '203.0.113.5')).statusCode, 413);
    const bulk = { token, mode: 'selected', ids: ['clip_000', 'clip_001'] };
    for (let i = 0; i < 12; i++) {
      const r = await send('/api/export', bulk);
      assert.equal(r.statusCode, 413);
      assert.equal(r.headers['x-ratelimit-limit'], '12');
    }
    assert.equal((await send('/api/export', bulk)).statusCode, 429);
    // Direct callers cannot rotate a spoofed forwarding header to evade quota.
    for (let i = 0; i < 61; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/export', payload: one,
        remoteAddress: '192.0.2.9', headers: { 'x-forwarded-for': '198.51.100.' + i } });
      assert.equal(r.statusCode, i < 60 ? 413 : 429);
    }
  } finally { await app.close(); }
});


test('administrative benchmark mode disables export quotas while retaining request validation', async () => {
  const prior = process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  process.env.TF2_BENCHMARK_DISABLE_LIMITERS = '1';
  const f = fixture();
  f.rows[0]!.audio_bytes = 128 * 1024 * 1024 + 1;
  const app = buildServer(f.catalog, memoryMedia(), secret);
  if (prior === undefined) delete process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  else process.env.TF2_BENCHMARK_DISABLE_LIMITERS = prior;
  try {
    const { token } = (await app.inject('/api/search')).json();
    for (let i = 0; i < 65; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/export',
        payload: { token, mode: 'selected', ids: ['clip_000'] } });
      assert.equal(r.statusCode, 413);
      assert.equal(r.headers['x-ratelimit-limit'], undefined);
    }
    for (let i = 0; i < 15; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/cart/export',
        payload: { items: [{ snapshot: '1', clip_id: 'clip_000' }, { snapshot: '1', clip_id: 'clip_001' }] } });
      assert.equal(r.statusCode, 413);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/export', payload: {} })).statusCode, 400);
  } finally { await app.close(); }
});


test('administrative benchmark mode admits simultaneous exports from one client', { timeout: 5000 }, async () => {
  const prior = process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  process.env.TF2_BENCHMARK_DISABLE_LIMITERS = '1';
  let count = 0, release: () => void = () => {}, begun: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const allStarted = new Promise<void>(resolve => { begun = resolve; });
  const app = buildServer({ ...fixture().catalog, policy: async () => {
    if (++count === 10) begun(); await gate; return '0';
  } }, memoryMedia(), secret);
  if (prior === undefined) delete process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  else process.env.TF2_BENCHMARK_DISABLE_LIMITERS = prior;
  try {
    const calls = Array.from({ length: 10 }, () => app.inject({ method: 'POST',
      url: '/api/cart/export', payload: { items: [{ snapshot: '1', clip_id: 'missing' }] }
    }).then(r => r.statusCode));
    await allStarted;
    release();
    assert.deepEqual(await Promise.all(calls), Array(10).fill(409));
  } finally { release(); await app.close(); }
});

test('every text-only page uses exact totals and still verifies the current policy', async () => {
  const {catalog, rows} = fixture();
  let epoch = 'initial';
  const pages: [string, number][] = [];
  const app = buildServer({
    ...catalog,
    policy: async () => epoch,
    textPage: async (_snapshot, query, after, limit) => {
      pages.push([after, limit]);
      if (query === 'withdraw') epoch = 'changed';
      if (query === 'unpublished') return undefined;
      if (query === 'empty') return { rows: [], count: 0, bytes: 0 };
      return { rows: rows.filter((row) => row.clip_id > after).slice(0, limit), count: rows.length, bytes: 5040 };
    },
  }, memoryMedia(), secret);
  try {
    const page = (await app.inject('/api/search?q=medic&limit=100')).json();
    assert.equal(page.clips.length, 100);
    assert.equal(page.count, 105);
    assert.equal(page.bytes, 5040);
    const next = (await app.inject('/api/search?' + new URLSearchParams({
      token: page.token, cursor: page.next, limit: '100',
    }))).json();
    assert.equal(next.clips.length, 5);
    assert.equal(next.count, 105);
    assert.equal(next.next, null);
    assert.equal((await app.inject('/api/search?q=medic&limit=1')).json().clips.length, 1);
    assert.deepEqual(pages, [['', 101], [page.clips[99].clip_id, 101], ['', 2]]);
    await app.inject('/api/search?q=medic&map=other&limit=100');
    assert.equal(pages.length, 3, 'other filters use the ordinary search');
    const empty = (await app.inject('/api/search?q=empty&limit=100')).json();
    assert.deepEqual([empty.clips, empty.count, empty.bytes, empty.next], [[], 0, 0, null]);
    const unpublished = await app.inject('/api/search?q=unpublished&limit=1');
    assert.equal(unpublished.statusCode, 200);
    assert.deepEqual(unpublished.json().clips.map((clip: { clip_id: string }) => clip.clip_id), [rows[0].clip_id],
      'a hidden index falls back to the ordinary search');
    assert.equal((await app.inject('/api/search?q=withdraw&limit=100')).statusCode, 409);
  } finally {
    await app.close();
  }
});


test('cart witness verifies policy and retained snapshot without reading clips or totals', async () => {
  const f = fixture();
  let epoch = 'initial';
  let calls = 0;
  const app = buildServer({
    ...f.catalog,
    search: async () => { throw Error('unexpected clip query'); },
    summary: async () => { throw Error('unexpected totals query'); },
    policy: async () => { calls++; return epoch; },
  }, memoryMedia(), secret);
  try {
    const url = '/api/cart/witness';
    const issued = await app.inject(url);
    assert.equal(issued.statusCode, 200);
    const { token } = issued.json();
    assert.equal(typeof token, 'string');
    assert.deepEqual(Object.keys(issued.json()), ['token']);
    const check = url + '?' + new URLSearchParams({ token });
    const verified = await app.inject(check);
    assert.equal(verified.statusCode, 200);
    assert.deepEqual(verified.json(), { token });
    assert.equal(calls, 4);
    assert.equal((await app.inject(check + 'invalid')).statusCode, 400);
    epoch = 'changed';
    assert.equal((await app.inject(check)).statusCode, 409);
    epoch = 'initial';
    f.expire();
    assert.equal((await app.inject(check)).statusCode, 410);
    assert.equal((await app.inject(url)).statusCode, 503);
  } finally {
    await app.close();
  }
});

function newestFixture() {
  const base = fixture();
  // Several sessions, tied offsets within a session, NULL demo offsets and NULL
  // recorded_at rows, which must come last.
  const rows: Clip[] = base.rows.map((r, i) => ({
    ...r,
    recorded_at: i % 10 === 9 ? null : new Date(Date.UTC(2026, 10, 1 + (i % 7))).toISOString(),
    demo_time_ms: i % 13 === 0 ? null : (i % 5) * 1000,
  }));
  const key = (r: Clip): NewestKey => ({
    at: r.recorded_at ?? '-infinity',
    offset: r.demo_time_ms === null ? '-9223372036854775808' : String(r.demo_time_ms),
    clip_id: r.clip_id,
  });
  // Negative when a sorts before b in newest-first order.
  const cmp = (a: NewestKey, b: NewestKey) => {
    const t = (s: string) => (s === '-infinity' ? -Infinity : Date.parse(s));
    const offset = BigInt(b.offset) - BigInt(a.offset);
    return t(b.at) - t(a.at) || (offset < 0n ? -1 : offset > 0n ? 1 : 0) ||
      (b.clip_id < a.clip_id ? -1 : b.clip_id > a.clip_id ? 1 : 0);
  };
  const ordered = [...rows].sort((a, b) => cmp(key(a), key(b)));
  const calls: { after?: NewestKey; filters: Filters }[] = [];
  const summaries: Filters[] = [];
  const catalog: Catalog = {
    ...base.catalog,
    search: async () => assert.fail('newest order must not use clip ID paging'),
    summary: async (_s, f) => {
      summaries.push(f);
      return { count: rows.length, bytes: rows.length * 48 };
    },
    newest: async (_s, filters, after, limit) => {
      calls.push({ after, filters });
      return ordered
        .filter((r) => !after || cmp(after, key(r)) < 0)
        .slice(0, limit)
        .map((clip) => ({ clip, key: key(clip) }));
    },
  };
  return { catalog, ordered, calls, summaries };
}

test('newest order pages newest first with NULL recorded_at last and keeps order in the token', async () => {
  const { catalog, ordered, calls, summaries } = newestFixture();
  const app = buildServer(catalog, memoryMedia(), secret);
  try {
    const first = (await app.inject('/api/search?limit=50&order=newest')).json();
    assert.equal(tokens(secret).read<{ order?: string }>(first.token).order, 'newest');
    const pages = [first];
    while (pages.at(-1)!.next) {
      assert.ok(pages.length < 4, 'paging must terminate');
      const response = await app.inject('/api/search?' + new URLSearchParams({
        token: first.token, cursor: pages.at(-1)!.next, limit: '50',
      }));
      assert.equal(response.statusCode, 200);
      pages.push(response.json());
    }
    assert.deepEqual(pages.map((p) => p.clips.length), [50, 50, 5]);
    const ids = pages.flatMap((p) => p.clips.map((c: Clip) => c.clip_id));
    assert.deepEqual(ids, ordered.map((r) => r.clip_id));
    assert.equal(new Set(ids).size, ordered.length);
    const listed = pages.flatMap((p) => p.clips as Clip[]);
    const firstNull = listed.findIndex((c) => c.recorded_at === null);
    assert.ok(firstNull > 0 && listed.slice(firstNull).every((c) => c.recorded_at === null),
      'NULL recorded_at rows come last');
    assert.deepEqual(calls.map((c) => c.after?.clip_id), [undefined, ids[49], ids[99]]);
    assert.deepEqual(summaries, [{}, {}, {}], 'order is not a filter, so unfiltered totals stay unfiltered');
    // Restating the same order on a paging request is accepted.
    const same = await app.inject('/api/search?' + new URLSearchParams({
      token: first.token, cursor: first.next, limit: '50', order: 'newest',
    }));
    assert.equal(same.statusCode, 200);
    assert.deepEqual(same.json().clips, pages[1]!.clips);
  } finally {
    await app.close();
  }
});

test('newest and clip order cursors cannot be mixed, tampered or reordered', async () => {
  const { catalog } = newestFixture();
  const app = buildServer({ ...catalog, search: fixture().catalog.search }, memoryMedia(), secret);
  const t = tokens(secret);
  try {
    const newest = (await app.inject('/api/search?limit=10&order=newest')).json();
    const clip = (await app.inject('/api/search?limit=10')).json();
    assert.ok(newest.next && clip.next);
    const status = async (p: Record<string, string>) =>
      (await app.inject('/api/search?' + new URLSearchParams({ limit: '10', ...p }))).statusCode;
    assert.equal(await status({ token: newest.token, cursor: newest.next }), 200);
    assert.equal(await status({ token: newest.token, cursor: clip.next }), 400);
    assert.equal(await status({ token: clip.token, cursor: newest.next }), 400);
    assert.equal(await status({ token: clip.token, cursor: clip.next, order: 'newest' }), 400);
    assert.equal(await status({ token: newest.token, cursor: newest.next + 'x' }), 400);
    assert.equal(await status({ order: 'oldest' }), 400);
    // A correctly signed cursor with a malformed key is still rejected.
    const bound = t.read<object>(newest.token);
    for (const key of [
      undefined,
      { at: '2026-11-01T00:00:00Z', offset: '1e3', clip_id: 'x' },
      { at: 1, offset: '0', clip_id: 'x' },
    ])
      assert.equal(await status({ token: newest.token, cursor: t.sign({ bound, key }) }), 400);
    // A clip ID cursor re-signed under the newest bound is rejected as well.
    assert.equal(await status({ token: newest.token, cursor: t.sign({ bound, after: 'clip_050' }) }), 400);
  } finally {
    await app.close();
  }
});
