// serveAudio and ZIP export from a real PgCatalog row (bigint audio_bytes arrives
// as a string) through the production BrokerMediaStore and unix-socket transport.
// CI creates the disposable database from the migrated `publisher` template.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { PgCatalog } from '../src/catalog.js';
import { MediaAllowlist, encodeAllowlist } from '../src/media-allowlist.js';
import { BrokerMediaStore, MediaPool, brokerTransport, type Media } from '../src/media-store.js';
import { buildServer } from '../src/server.js';
import { md5, sha256, socketBroker, syntheticWav } from './media-fixture.js';
import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';

const url = process.env.MEDIA_SERVE_TEST_DATABASE_URL;

test('PostgreSQL rows serve full, ranged, HEAD and ZIP audio through the broker socket', { skip: !url, timeout: 30_000 }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const dir = await mkdtemp(join(tmpdir(), 'tf2-media-pg-'));
  const object = syntheticWav(24_000, 11);
  const broker = await socketBroker(join(dir, 'b.sock'), [object]);
  try {
    assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db, 'media_serve', 'Use the disposable media_serve database');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM catalog.snapshots')).rows[0].n, 0, 'Start from an empty migrated catalog');
    await pool.query(
      `INSERT INTO catalog.snapshots(expires_at) VALUES(now()+interval '1 day');
       INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES('synthetic-demo','synthetic-digest',1,'{}');`,
    );
    await pool.query(
      `INSERT INTO catalog.clips(revision_id,clip_id,steam_id,recorded_at,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source,source_ordinal,round_number,demo_time_ms)
       VALUES(1,'synthetic-clip','76561198000000000','2026-01-01','Synthetic','synthetic.wav',1000,$1,$2,'corroborated','{}',0,1,500)`,
      [object.length, sha256(object)],
    );
    // Failed catalog statements go into the assertion messages: the route only answers 500.
    const failures: string[] = [];
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    pool.query = (async (...args: unknown[]) => {
      try {
        return await query(...args);
      } catch (error) {
        failures.push(`${(error as { code?: string }).code}: ${(error as Error).message}`);
        throw error;
      }
    }) as typeof pool.query;
    const catalog = new PgCatalog(pool, syntheticFixtureAuthority(pool));
    const media: Media = {
      store: new BrokerMediaStore(brokerTransport(join(dir, 'b.sock'))),
      allowlist: MediaAllowlist.parse(encodeAllowlist([{ sha256: sha256(object), md5: md5(object) }])),
      play: new MediaPool('play', 32 * 1024 * 1024),
      bulk: new MediaPool('bulk', 96 * 1024 * 1024),
    };
    const app = buildServer(catalog, media, 'synthetic-media-serve-secret-32-characters');
    try {
      // A filter keeps the search on serve.clips. The unfiltered summary reads
      // serve.player_directory, which the receiver publishes and the migrations do not create.
      const search = await app.inject('/api/search?limit=1&demoId=synthetic-demo');
      assert.equal(search.statusCode, 200, `${search.body} ${failures.join('; ')}`);
      const { token, clips } = search.json();
      assert.equal(clips[0].clip_id, 'synthetic-clip');
      const snapshot = (await catalog.snapshot())!.snapshot_id;
      const [row] = await catalog.search(snapshot, {}, '', 1, ['synthetic-clip']);
      assert.equal(typeof row!.audio_bytes, 'string', 'PostgreSQL bigint arrives as a string');

      const audio = '/api/clips/synthetic-clip/audio?' + new URLSearchParams({ token });
      const full = await app.inject(audio);
      assert.equal(full.statusCode, 200, `${full.body} ${failures.join('; ')}`);
      assert.ok(full.rawPayload.equals(object));
      const part = await app.inject({ url: audio, headers: { range: 'bytes=0-43' } });
      assert.equal(part.statusCode, 206);
      assert.equal(part.headers['content-range'], `bytes 0-43/${object.length}`);
      assert.ok(part.rawPayload.equals(object.subarray(0, 44)));
      const head = await app.inject({ url: audio, method: 'HEAD' });
      assert.equal(head.statusCode, 200);
      assert.equal(head.headers['content-length'], String(object.length));

      const zip = await app.inject({ method: 'POST', url: '/api/export', payload: { token, mode: 'selected', ids: ['synthetic-clip'] } });
      assert.equal(zip.statusCode, 200, `${zip.body} ${failures.join('; ')}`);
      assert.ok(zip.rawPayload.includes(Buffer.from(`clips/${snapshot}/synthetic-clip.wav`)));
      assert.ok(zip.rawPayload.includes(object), 'the stored member is the exact object');
      assert.deepEqual(broker.requests.map((r) => [r.method, r.range]), [
        ['GET', undefined], ['GET', 'bytes=0-43'], ['HEAD', undefined], ['GET', undefined],
      ]);
      assert.equal(media.play.inUse + media.bulk.inUse, 0);
    } finally {
      await app.close();
    }
  } finally {
    await broker.close();
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});
