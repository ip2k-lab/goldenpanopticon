import { memoryMedia } from './media-fixture.js';
import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import Fastify from 'fastify';
import { registerMememelderRoutes } from '../src/mememelder.js';
import {
  PgMememelderVocabularyCatalog,
  registerMememelderVocabularyRoutes,
} from '../src/mememelder-vocabulary.js';
import { PgRemixCatalog } from '../src/remix-catalog.js';
const url =
  process.env.MEMEMELDER_TEST_DATABASE_URL ?? process.env.REMIX_TEST_DATABASE_URL;
test(
  'PostgreSQL16 Mememelder: Unicode boundaries, policy epoch, identity, historical snapshots and exclusions',
  { skip: !url },
  async () => {
    const owner = new Pool({ connectionString: url });
    let reader: Pool | undefined;
    try {
      await owner.query(`CREATE SCHEMA catalog;CREATE SCHEMA serve;
 CREATE TABLE catalog.privacy_policy(epoch bigint NOT NULL);INSERT INTO catalog.privacy_policy VALUES(0);CREATE VIEW serve.policy AS SELECT epoch FROM catalog.privacy_policy;
 CREATE TABLE catalog.excluded_speakers(steam_id text PRIMARY KEY);
 CREATE TABLE catalog.withdrawals(clip_id text PRIMARY KEY);
 CREATE TABLE catalog.snapshots(snapshot_id bigint PRIMARY KEY,expires_at timestamptz);
 CREATE TABLE catalog.clips(snapshot_id bigint,clip_id text,speaker_name text,steam_id text,audio_path text,audio_sha256 text,audio_bytes bigint,duration_ms bigint,quality text,transcript text,recorded_at timestamptz,map text);
 CREATE TABLE catalog.words(snapshot_id bigint,clip_id text,word_index integer,text text,start_sample bigint,end_sample bigint,sample_rate integer,frame_count bigint,alignment_status text,alignment_confidence double precision);
 CREATE VIEW serve.snapshots AS SELECT * FROM catalog.snapshots WHERE expires_at IS NULL OR expires_at>now();
 CREATE VIEW serve.clips AS SELECT c.* FROM catalog.clips c JOIN serve.snapshots s USING(snapshot_id) WHERE NOT EXISTS(SELECT 1 FROM catalog.withdrawals x WHERE x.clip_id=c.clip_id) AND NOT EXISTS(SELECT 1 FROM catalog.excluded_speakers e WHERE e.steam_id=c.steam_id);
 CREATE VIEW serve.words AS SELECT w.* FROM catalog.words w JOIN serve.clips c USING(snapshot_id,clip_id);
 INSERT INTO catalog.snapshots VALUES(7,NULL),(5,now()+interval '1 day'),(6,now()-interval '1 day');
 INSERT INTO catalog.clips VALUES(7,'clip-a','100%_Synthetic','76561198000000000','a.wav',repeat('a',64),10044,209,'clean'),(7,'clip-b','Other','76561198000000001','b.wav',repeat('b',64),10044,209,'clean');
 INSERT INTO catalog.words VALUES(7,'clip-a',0,'ＨÉLLO,',100,600,24000,5000,'aligned',-.1),(7,'clip-a',1,'don’t',1100,1600,24000,5000,'aligned',-.2),(7,'clip-a',2,'unaligned',2100,2600,24000,5000,'unalignable',NULL),(7,'clip-a',3,'zero',3100,3100,24000,5000,'aligned',-.1),(7,'clip-a',4,'outside',4100,5100,24000,5000,'aligned',-.1),(7,'clip-a',5,'हिन्दी',100,600,24000,5000,'aligned',-.1),(7,'clip-b',0,'exclusive',100,600,24000,5000,'aligned',-.1);
 INSERT INTO catalog.clips SELECT 5,clip_id,speaker_name,steam_id,audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips;INSERT INTO catalog.words SELECT 5,clip_id,word_index,text,start_sample,end_sample,sample_rate,frame_count,alignment_status,alignment_confidence FROM catalog.words;
 CREATE ROLE remix_reader LOGIN PASSWORD 'synthetic-only';GRANT USAGE ON SCHEMA serve TO remix_reader;GRANT SELECT ON ALL TABLES IN SCHEMA serve TO remix_reader;`);
      const readUrl = new URL(url!);
      readUrl.username = 'remix_reader';
      readUrl.password = 'synthetic-only';
      reader = new Pool({
        connectionString: readUrl.toString(),
        options:
          '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog',
      });
      const catalog = new PgRemixCatalog(reader, syntheticFixtureAuthority(reader));
      assert.equal((await catalog.snapshot())?.snapshot_id, '7');
      assert.equal(await catalog.policyEpoch(), '0');
      assert.equal(await catalog.snapshot('6'), undefined);
      const rows = await catalog.words('7', '76561198000000000', [
        'héllo',
        "don't",
        'unaligned',
        'zero',
        'outside',
        'exclusive',
        'हिन्दी',
      ]);
      assert.deepEqual(
        rows.map((w) => w.text),
        ['ＨÉLLO,', 'don’t', 'हिन्दी'],
      );
      assert.equal(rows[0].start_sample, 100);
      assert.equal(rows[0].alignment_confidence, -0.1);
      assert.deepEqual(
        (
          await catalog.words(
            '7',
            '76561198000000000',
            ['héllo', "don't", 'हिन्दी'],
            true,
          )
        ).map((w) => [w.clip_id, w.word_index, w.text, w.start_sample]).sort(),
        rows.map((w) => [w.clip_id, w.word_index, w.text, w.start_sample]).sort(),
      );
      // More than a candidate window of catalog duplicates must not bury a
      // genuinely different recording before the acoustic candidate cap.
      await owner.query(`
        INSERT INTO catalog.clips SELECT 7,'copy-'||n,speaker_name,steam_id,audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips CROSS JOIN generate_series(1,67) n WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.words SELECT 7,'copy-'||n,word_index,text,start_sample,end_sample,sample_rate,frame_count,alignment_status,0 FROM catalog.words CROSS JOIN generate_series(1,67) n WHERE snapshot_id=7 AND clip_id='clip-a' AND word_index=0;
        INSERT INTO catalog.clips SELECT 7,'take-z',speaker_name,steam_id,'z.wav',repeat('z',64),audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.words SELECT 7,'take-z',word_index,text,start_sample,end_sample,sample_rate,frame_count,alignment_status,-1 FROM catalog.words WHERE snapshot_id=7 AND clip_id='clip-a' AND word_index=0;
      `);
      try {
        const alternatives = await catalog.words(
          '7',
          '76561198000000000',
          ['héllo'],
          true,
        );
        assert.equal(alternatives.length, 2);
        const steamid = '76561198000000000';
        const first = await catalog.occurrences('7', steamid, 'héllo', 1);
        const second = await catalog.occurrences('7', steamid, 'héllo', 10, first[0]);
        assert.equal(first.length, 1);
        assert.equal(second.length, 1);
        assert.equal(second[0].clip_id, 'take-z');
        // Distinct aligned intervals in one WAV are separate occurrences, even
        // when the automatic planner would discard all takes after rank 64.
        await owner.query(`INSERT INTO catalog.words
          SELECT 7,'clip-a',n,'extra',10*n,10*n+7,24000,5000,'aligned',0
          FROM generate_series(100,170) n`);
        const allTakes = await catalog.words('7', steamid, ['extra'], true);
        assert.equal(allTakes.length, 71, 'discovery is not capped at 64');
        assert(allTakes.every((take) => take.discovery_count === 71), 'per-word completeness is decoded');
        const window = await catalog.occurrences('7', steamid, 'extra', 50);
        const tail = await catalog.occurrences('7', steamid, 'extra', 50, window.at(-1));
        assert.equal(window.length, 50);
        assert.equal(tail.length, 21);
        const last = tail.at(-1)!;
        const selected = await catalog.selectedWords('7', steamid, [{ ...last, word: 'extra' }]);
        assert.equal(selected[0].start_sample, 1700);
        assert.equal((await catalog.selectedWords('7','76561198000000001',[{ ...last, word:'extra' }])).length,0);
        await owner.query("DELETE FROM catalog.words WHERE text='extra'");
        assert(alternatives.some((w) => w.clip_id === 'take-z'));
        assert.equal(
          (await catalog.words('7', '76561198000000001', ['héllo'], true)).length,
          0,
        );
      } finally {
        await owner.query(
          "DELETE FROM catalog.words WHERE clip_id LIKE 'copy-%' OR clip_id='take-z'; DELETE FROM catalog.clips WHERE clip_id LIKE 'copy-%' OR clip_id='take-z'",
        );
      }

      await owner.query(`INSERT INTO catalog.clips SELECT 7,'context-line',speaker_name,steam_id,audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.words VALUES(7,'context-line',0,'go',0,100,24000,5000,'aligned',-.1),(7,'context-line',1,'go',100,200,24000,5000,'aligned',-.1),(7,'context-line',2,'left',200,300,24000,5000,'aligned',-.1),(7,'context-line',3,'now',300,400,24000,5000,'aligned',-.1),(7,'context-line',5,'gap',500,600,24000,5000,'aligned',-.1);
      `);
      const vocabulary = new PgMememelderVocabularyCatalog(reader, syntheticFixtureAuthority(reader));
      const cloud = await vocabulary.vocabulary('7', '76561198000000000', '', 60);
      assert.deepEqual(
        new Set(cloud.map((word) => word.token)),
        new Set(['héllo', "don't", 'हिन्दी', 'go', 'left', 'now', 'gap']),
      );
      assert.deepEqual(
        await vocabulary.continuations('7', '76561198000000000', ['héllo'], 'do', 8),
        [{ token: "don't", count: 1 }],
      );
      assert.deepEqual(
        await vocabulary.continuations('7', '76561198000000000', ["don't"], '', 8),
        [],
      );
      assert.deepEqual(
        await vocabulary.continuations('7', '76561198000000000', ['go', 'go'], '', 8),
        [{ token: 'left', count: 1 }],
      );
      assert.deepEqual(
        await vocabulary.continuations(
          '7',
          '76561198000000000',
          ['go', 'go', 'left'],
          '',
          8,
        ),
        [{ token: 'now', count: 1 }],
      );
      assert.deepEqual(
        await vocabulary.continuations('7', '76561198000000000', ['now'], '', 8),
        [],
      );
      assert.deepEqual(
        await vocabulary.continuations('7', '76561198000000001', ['héllo'], '', 8),
        [],
      );
      assert.deepEqual(
        await vocabulary.continuations(
          '7',
          '76561198000000000',
          ['héllo', "don't"],
          '',
          8,
        ),
        [],
      );
      // Compare the new positional multiset with the exact previous self-join.
      // Reuse only the unchanged eligibility CTE; the count algorithms differ.
      const originalCompletion = async (snapshot: string, id: string, context: string[], prefix: string) => {
        let captured = '';
        const capture = {query: async (sql: string) => {captured = sql; return {rows: []};}};
        await new PgMememelderVocabularyCatalog(capture as never).continuations(snapshot, id, context, prefix, 9);
        const boundary = captured.indexOf('), positions AS (');
        assert(boundary > 0);
        const joins = context.map((_word, i) => `JOIN usable_words p${i} ON p${i}.snapshot_id=w.snapshot_id AND p${i}.clip_id=w.clip_id AND p${i}.word_index=w.word_index-${context.length-i} AND p${i}.token=$${i+6}`).join(' ');
        return (await reader!.query(captured.slice(0, boundary+1) + `, counts AS (
SELECT w.token,count(*)::integer AS count FROM usable_words w ${joins}
WHERE left(w.token,char_length($3))=$3 GROUP BY w.token)
SELECT token,count FROM counts ORDER BY count DESC,token COLLATE "C" LIMIT $4 OFFSET $5`, [snapshot,id,prefix,9,0,...context])).rows;
      };
      try {
        // Duplicate clips and unequal token copies multiply the legacy join.
        await owner.query(`INSERT INTO catalog.clips SELECT * FROM catalog.clips WHERE snapshot_id=7 AND clip_id='context-line';
          INSERT INTO catalog.words SELECT * FROM catalog.words WHERE snapshot_id=7 AND clip_id='context-line' AND word_index IN(0,1);
          INSERT INTO catalog.words SELECT snapshot_id,clip_id,1,'other',start_sample,end_sample,sample_rate,frame_count,alignment_status,alignment_confidence FROM catalog.words WHERE snapshot_id=7 AND clip_id='context-line' AND word_index=0 LIMIT 1;`);
        for (const snapshot of ['5','7','6']) for (const id of ['76561198000000000','76561198000000001'])
          for (const context of [['go'],['go','go'],['go','go','left'],['left','now'],['now'],['héllo']])
            for (const prefix of ['', 'l'])
              assert.deepEqual(await vocabulary.continuations(snapshot,id,context,prefix,9), await originalCompletion(snapshot,id,context,prefix));
      } finally {
        await owner.query("DELETE FROM catalog.words WHERE snapshot_id=7 AND clip_id='context-line'; DELETE FROM catalog.clips WHERE snapshot_id=7 AND clip_id='context-line'; INSERT INTO catalog.clips SELECT 7,'context-line',speaker_name,steam_id,audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a'; INSERT INTO catalog.words VALUES(7,'context-line',0,'go',0,100,24000,5000,'aligned',-.1),(7,'context-line',1,'go',100,200,24000,5000,'aligned',-.1),(7,'context-line',2,'left',200,300,24000,5000,'aligned',-.1),(7,'context-line',3,'now',300,400,24000,5000,'aligned',-.1),(7,'context-line',5,'gap',500,600,24000,5000,'aligned',-.1)");
      }

      assert.deepEqual(await catalog.speakers('7', '', 12), [
        { steamid: '76561198000000000', name: '100%_Synthetic', clip_count: 2 },
        { steamid: '76561198000000001', name: 'Other', clip_count: 1 },
      ]);
      assert.deepEqual(await catalog.speakers('7', '100%_', 12), [
        { steamid: '76561198000000000', name: '100%_Synthetic', clip_count: 2 },
      ]);
      assert.equal((await catalog.speakers('7', '100ZZSynthetic', 12)).length, 0);
      assert.deepEqual(await catalog.speakers('7', '76561198000000001', 12), [
        { steamid: '76561198000000001', name: 'Other', clip_count: 1 },
      ]);
      await owner.query(`
        INSERT INTO catalog.clips SELECT 7,'picker-empty','A empty','76561198000000002',audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.clips SELECT 7,'picker-a','alpha','76561198000000003',audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.clips SELECT 7,'picker-b','Alpha','76561198000000004',audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.clips SELECT 7,'picker-z','zulu','76561198000000003',audio_path,audio_sha256,audio_bytes,duration_ms,quality FROM catalog.clips WHERE snapshot_id=7 AND clip_id='clip-a';
        INSERT INTO catalog.words VALUES
          (7,'picker-empty',0,'empty',0,100,24000,5000,'unalignable',NULL),
          (7,'picker-a',0,'first',0,100,24000,5000,'aligned',-.1),
          (7,'picker-a',1,'repeat',100,200,24000,5000,'aligned',-.1),
          (7,'picker-b',0,'first',0,100,24000,5000,'aligned',-.1),
          (7,'picker-z',0,'first',0,100,24000,5000,'aligned',-.1);
      `);
      try {
        assert.deepEqual(await catalog.speakers('7', '', 12), [
          {
            steamid: '76561198000000000',
            name: '100%_Synthetic',
            clip_count: 2,
          },
          { steamid: '76561198000000004', name: 'Alpha', clip_count: 1 },
          { steamid: '76561198000000001', name: 'Other', clip_count: 1 },
          { steamid: '76561198000000003', name: 'zulu', clip_count: 2 },
        ]);
        // Cloud search includes unalignable speakers and keeps shared names distinct.
        assert.deepEqual(await catalog.speakers('7', 'empty', 12, 'cloud'), [
          { steamid: '76561198000000002', name: 'A empty', clip_count: 1 },
        ]);
        assert.deepEqual((await catalog.speakers('7', 'lph', 12, 'cloud')).map(s => s.steamid), [
          '76561198000000003', '76561198000000004',
        ]);
        assert.deepEqual((await catalog.speakers('7', 'zulu', 12, 'cloud')).map(s => s.steamid), ['76561198000000003']);
        assert.deepEqual((await catalog.speakers('7', '76561198000000004', 12, 'cloud')).map(s => s.steamid), ['76561198000000004']);
        assert.deepEqual(await catalog.speakers('5', 'empty', 12, 'cloud'), []);
        // Search selects matching clips before computing their name and count.
        assert.deepEqual(await catalog.speakers('7', 'ALPHA', 1), [
          { steamid: '76561198000000003', name: 'alpha', clip_count: 1 },
        ]);
      } finally {
        await owner.query(
          "DELETE FROM catalog.words WHERE clip_id LIKE 'picker-%'; DELETE FROM catalog.clips WHERE clip_id LIKE 'picker-%'",
        );
      }
      // The broad picker owns a dedicated read-only transaction. Concurrent
      // selective lookups must not inherit its planner setting.
      const expectedPicker = await catalog.speakers('7', '', 12);
      await Promise.all(Array.from({ length: 4 }, async () => {
        assert.deepEqual(await catalog.speakers('7', '', 12), expectedPicker);
        assert.deepEqual(await catalog.speakers('7', '76561198000000001', 12), [
          { steamid: '76561198000000001', name: 'Other', clip_count: 1 },
        ]);
      }));
      for (const setting of await Promise.all(Array.from({ length: 4 }, () => reader!.query('SHOW enable_nestloop'))))
        assert.equal(setting.rows[0].enable_nestloop, 'on');

      // Force a real PostgreSQL cancellation while the transaction-local
      // setting is active, then reuse that exact pool connection.
      const timedReader = new Pool({ connectionString: readUrl.toString(), max: 1,
        options: '-c default_transaction_read_only=on -c statement_timeout=50 -c search_path=pg_catalog -c jit=on' });
      const blocker = await owner.connect();
      try {
        await blocker.query('BEGIN; LOCK TABLE catalog.clips IN ACCESS EXCLUSIVE MODE');
        await assert.rejects(new PgRemixCatalog(timedReader).speakers('7', '', 12),
          (error: any) => error.code === '57014');
        await assert.rejects(new PgMememelderVocabularyCatalog(timedReader).continuations('7', '76561198000000000', ['go'], '', 9),
          (error: any) => error.code === '57014');
        await blocker.query('ROLLBACK');
        assert.deepEqual(await new PgMememelderVocabularyCatalog(timedReader).continuations('7', '76561198000000000', ['go', 'go'], '', 9), [{token:'left',count:1}]);
        assert.equal((await timedReader.query('SHOW enable_nestloop')).rows[0].enable_nestloop, 'on');
        assert.equal((await timedReader.query('SHOW jit')).rows[0].jit, 'on');
        assert.equal((await timedReader.query('SELECT 1 AS healthy')).rows[0].healthy, 1);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
        await timedReader.end();
      }
      assert.deepEqual(await catalog.current('7', '76561198000000001', ['clip-a']), []);
      await owner.query(
        "INSERT INTO catalog.excluded_speakers VALUES('76561198000000000');UPDATE catalog.privacy_policy SET epoch=epoch+1",
      );
      assert.equal(await catalog.policyEpoch(), '1');
      assert.deepEqual(await catalog.words('5', '76561198000000000', ['héllo']), []);
      assert.deepEqual(
        await catalog.words('5', '76561198000000000', ['héllo'], true),
        [],
      );
      assert.deepEqual(
        await catalog.words('7', '76561198000000000', ['héllo'], true),
        [],
      );
      const app = Fastify();
      registerMememelderRoutes(app, catalog, memoryMedia());
      registerMememelderVocabularyRoutes(app, vocabulary);
      try {
        for (const snapshot of ['5', '7'])
          assert.equal(
            (
              await app.inject({
                method: 'POST',
                url: '/api/mememelder',
                payload: {
                  steamid: '76561198000000000',
                  snapshot,
                  text: 'héllo',
                },
              })
            ).statusCode,
            422,
          );
        for (const snapshot of ['5', '7']) {
          const picker = await app.inject(
            `/api/mememelder/speakers?q=&snapshot=${snapshot}&limit=12`,
          );
          assert.equal(picker.statusCode, 200);
          const cloudPicker = await app.inject(`/api/mememelder/speakers?q=100&snapshot=${snapshot}&limit=12&purpose=cloud`);
          assert.equal(cloudPicker.statusCode, 200);
          assert.deepEqual(cloudPicker.json().speakers, []);
          assert.deepEqual(picker.json().speakers, [
            { steamid: '76561198000000001', name: 'Other', clip_count: 1 },
          ]);
          assert.deepEqual(
            (
              await app.inject(
                `/api/mememelder/vocabulary?steamid=76561198000000000&snapshot=${snapshot}`,
              )
            ).json().words,
            [],
          );
          assert.deepEqual(
            (
              await app.inject({
                method: 'POST',
                url: '/api/mememelder/complete',
                payload: {
                  steamid: '76561198000000000',
                  snapshot,
                  text: 'héllo ',
                },
              })
            ).json().suggestions,
            [],
          );
        }
      } finally {
        await app.close();
      }
      await owner.query(
        "DELETE FROM catalog.excluded_speakers; UPDATE catalog.privacy_policy SET epoch=epoch+1; INSERT INTO catalog.withdrawals VALUES('clip-a')",
      );
      assert.deepEqual(await vocabulary.vocabulary('5', '76561198000000000', '', 60), []);
      assert.deepEqual(
        new Set(
          (await vocabulary.vocabulary('7', '76561198000000000', '', 60)).map(
            (word) => word.token,
          ),
        ),
        new Set(['go', 'left', 'now', 'gap']),
      );
      await owner.query("INSERT INTO catalog.withdrawals VALUES('context-line')");
      assert.deepEqual(await catalog.words('7', '76561198000000000', ['héllo']), []);
      assert.deepEqual(
        await catalog.words('7', '76561198000000000', ['héllo'], true),
        [],
      );
      assert.deepEqual(await catalog.current('7', '76561198000000000', ['clip-a']), []);
      assert.deepEqual(await vocabulary.vocabulary('7', '76561198000000000', '', 60), []);
      await assert.rejects(
        reader.query('SELECT * FROM catalog.words'),
        /permission denied/,
      );
      await assert.rejects(
        reader.query("INSERT INTO catalog.withdrawals VALUES('forbidden')"),
      );
    } finally {
      await reader?.end();
      await owner.end();
    }
  },
);
