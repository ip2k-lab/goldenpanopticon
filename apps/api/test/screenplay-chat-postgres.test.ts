import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import Fastify from 'fastify';
import { HttpError } from '../src/catalog.js';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';

const url = process.env.SCREENPLAY_CHAT_TEST_DATABASE_URL;
const steam = '76561198000000000', other = '76561198000000001';
// This transaction creates all fixtures and the limited reader role, then rolls them back.
// Run only against a disposable database named screenplay_chat, never a serving database.
test('real SQL chat/event union: filtered LIMIT, repeat/reverse cursors, scopes, exclusions and optional grants',
  { skip: !url, timeout: 30000 }, async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    app.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.statusCode : 400).send({ error: String(error) }));
    try {
      assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db, 'screenplay_chat');
      await pool.query('BEGIN');
      await pool.query(`
        CREATE SCHEMA serve;
        CREATE SCHEMA chat_fixture;
        CREATE TABLE serve.policy(epoch bigint); INSERT INTO serve.policy VALUES(1);
        CREATE TABLE serve.snapshots(snapshot_id bigint,expires_at timestamptz); INSERT INTO serve.snapshots VALUES(12,NULL);
        CREATE TABLE serve.clips(snapshot_id bigint,clip_id text,steam_id text,speaker_name text,recorded_at timestamptz,round_time_ms bigint,transcript text,audio_path text,duration_ms bigint,audio_bytes bigint,audio_sha256 text,demo_id text,map text,round_number int,demo_time_ms bigint,identity_state text,quality text,source_ordinal int,demo_start_sample bigint,pcm_sample_rate int);
        CREATE TABLE serve.words(snapshot_id bigint,clip_id text,word_index int,text text,start_ms bigint,end_ms bigint,start_sample bigint,end_sample bigint,sample_rate int,frame_count bigint,alignment_status text,demo_time_ms bigint,recorded_at timestamptz,round_time_ms bigint);
        CREATE TABLE serve.gameplay_events(snapshot_id bigint,event_id text,demo_id text,source_ordinal int,kind text,demo_time_ms bigint,demo_tick bigint,time_basis text,round_number int,round_time_ms bigint,round_time_basis text,recorded_at timestamptz,recorded_at_basis text,map text,actor_steam_id text,actor_handle text,actor_identity_status text,target_steam_id text,target_handle text,target_identity_status text,team text,player_class text,actor_context_basis text,x float8,y float8,z float8,callout text,callout_basis text,actor_is_world boolean,location_basis text,location_xy_tick bigint,location_z_tick bigint,participants jsonb DEFAULT '[]',environment_value text,environment_basis text,environment_confidence float8,headshot boolean,objective_name text);
        CREATE TABLE chat_fixture.rows(snapshot_id bigint,demo_id text,chat_id text,source_ordinal int,demo_time_ms bigint,demo_tick bigint,round_number int,round_time_ms bigint,recorded_at timestamptz,map text,steam_id text,handle text,channel text,is_dead boolean,text text);
        CREATE TABLE chat_fixture.excluded(steam_id text);
        CREATE TABLE chat_fixture.withdrawn(demo_id text);
        CREATE VIEW serve.player_chat AS SELECT * FROM chat_fixture.rows h
          WHERE steam_id ~ '^[0-9]{17}$' AND NOT EXISTS(SELECT 1 FROM chat_fixture.excluded x WHERE x.steam_id=h.steam_id)
          AND NOT EXISTS(SELECT 1 FROM chat_fixture.withdrawn w WHERE w.demo_id=h.demo_id);
        INSERT INTO serve.clips(snapshot_id,clip_id,steam_id,speaker_name,recorded_at,transcript,demo_id,round_number,demo_time_ms,source_ordinal) VALUES
          (12,'cue','${other}','Synthetic cue','2026-01-01','Synthetic cue','demo',1,300,3),
          (12,'own','${steam}','Synthetic sender','2026-01-01','Synthetic speech','demo',1,400,4),
          (12,'next-day','${steam}','Synthetic sender','2026-01-02','Synthetic next day','later',1,400,4);
        INSERT INTO serve.gameplay_events(snapshot_id,event_id,demo_id,source_ordinal,kind,demo_time_ms,recorded_at,actor_steam_id) VALUES
          (12,'event-first','demo',1,'player_spawn',100,'2026-01-01','${steam}'),
          (12,'event-second','demo',2,'player_spawn',200,'2026-01-01','${steam}'),
          (12,'event-last','demo',7,'player_spawn',700,'2026-01-01','${steam}');
        INSERT INTO chat_fixture.rows VALUES
          (12,'demo','typed',4,400,24,1,300,'2026-01-01','cp_synthetic','${steam}','Synthetic sender','team',false,'Synthetic typed text'),
          (12,'demo','typed-other',5,500,30,1,400,'2026-01-01','cp_synthetic','${other}','Synthetic cue','global',true,'Synthetic other text'),
          (12,'demo','typed-null',6,NULL,NULL,NULL,NULL,'2026-01-01','cp_synthetic','${steam}','Synthetic sender','global',NULL,'Synthetic unknown clock'),
          (12,'chat-only','typed',1,100,6,1,100,'2026-01-02','cp_synthetic','${steam}','Synthetic sender','global',false,'Synthetic independent demo'),
          (11,'demo','old-snapshot',1,100,6,1,100,'2026-01-01','cp_synthetic','${steam}','Synthetic sender','global',false,'Synthetic historical text'),
          (12,'demo','unresolved',1,100,6,1,100,'2026-01-01','cp_synthetic',NULL,'Synthetic sender','global',false,'Synthetic unresolved sender');
        CREATE ROLE screenplay_chat_reader;
        GRANT USAGE ON SCHEMA serve TO screenplay_chat_reader;
        GRANT SELECT ON ALL TABLES IN SCHEMA serve TO screenplay_chat_reader;
        SET LOCAL ROLE screenplay_chat_reader;
      `);
      const catalog = new PgScreenplayCatalog(pool,pool.query.bind(pool));
      registerScreenplayRoutes(app, catalog, new PgTranscriptCatalog(pool, syntheticFixtureAuthority(pool)), 'synthetic-chat-sql-secret-at-least-32-characters');
      const request = async (query: string, status = 200) => {
        const response = await app.inject(`/api/screenplay?${query}`);
        assert.equal(response.statusCode, status, response.body);
        return response.json();
      };
      const ids = (page: any) => page.entries.map((e: any) => e.chat?.chat_id ?? e.line?.clip_id ?? e.event?.event_id);
      const resume = (page: any, cursor: string, extra = '') =>
        `limit=1&token=${encodeURIComponent(page.token)}&cursor=${encodeURIComponent(cursor)}${extra}`;
      const all = await request('demoId=demo');
      // Equal source position remains distinct by type; chat is never a voice clip.
      assert.deepEqual(ids(all), ['event-first', 'event-second', 'cue', 'typed', 'own', 'typed-other', 'event-last', 'typed-null']);
      assert.deepEqual(all.entries.filter((e: any) => e.type === 'chat').map((e: any) => e.chat.source_ordinal), [4, 5, 6]);
      const typed = all.entries.find((e: any) => e.type === 'chat').chat;
      assert.equal(typed.demo_tick, 24);
      assert.equal(typeof typed.demo_tick, 'number');
      assert.deepEqual(Object.keys(typed).sort(), ['chat_id','demo_id','source_ordinal','demo_time_ms','demo_tick','round_number','round_time_ms','recorded_at','map','steam_id','handle','channel','is_dead','text'].sort());
      const off = await request('demoId=demo&showEvents=0&limit=1');
      assert.equal(off.previous, null);
      assert.deepEqual(ids(off), ['cue']);
      const second = await request(resume(off, off.next));
      assert.deepEqual(ids(second), ['typed']);
      assert.deepEqual(ids(await request(resume(off, off.next))), ['typed']);
      assert.deepEqual(ids(await request(resume(second, second.previous))), ['cue']);
      const collected = ids(off);
      let page = off, guard = 0;
      while (page.next) {
        assert.ok(++guard < 20, 'cursor must make progress');
        page = await request(resume(page, page.next));
        assert.equal(page.showEvents, false);
        assert.equal(page.entries.length, 1, 'no empty event-only page');
        assert.ok(page.entries.every((e: any) => e.type !== 'event'));
        collected.push(...ids(page));
      }
      assert.deepEqual(collected, ['cue', 'typed', 'own', 'typed-other', 'typed-null']);
      assert.equal(new Set(collected).size, collected.length);
      for (const extra of ['&showEvents=1', '&demoId=other-demo', '&day=2026-01-02', `&steamId=${other}`])
        await request(resume(off, off.next, extra), 400);
      assert.equal((await request('demoId=demo&showEvents=1&limit=1')).entries[0].type, 'event');
      const day = await request('day=2026-01-02&showEvents=0');
      assert.deepEqual(ids(day), ['typed', 'next-day']);
      assert.ok(day.entries.every((e: any) => (e.chat ?? e.line).recorded_at.startsWith('2026-01-02')));
      const sides = await request(`steamId=${steam}&demoId=demo&showEvents=0`);
      assert.deepEqual(ids(sides), ['cue', 'typed', 'own', 'typed-null']);
      assert.equal(sides.entries.find((e: any) => e.line?.clip_id === 'cue').role, 'cue');
      assert.ok(sides.entries.filter((e: any) => e.type === 'chat').every((e: any) => e.chat.steam_id === steam));
      const senderOnly = await catalog.entries('12', { demoId: 'demo', steamId: other, sides: true }, undefined, false, 100, false, false);
      assert.deepEqual(senderOnly.map(e => e.key.id), ['cue', 'typed-other']);
      const recent = await app.inject(`/api/speakers/${steam}/voice?showEvents=0`);
      assert.equal(recent.statusCode, 200, recent.body);
      assert.ok(recent.json().entries.every((e: any) => e.type === 'voice'));
      const cloud = await app.inject(`/api/speakers/${steam}/words`);
      assert.equal(cloud.statusCode, 200, cloud.body);
      assert.ok(!cloud.body.includes('typed'));
      assert.equal(await catalog.chatsAvailable(), true);
      await pool.query(`RESET ROLE; INSERT INTO chat_fixture.excluded VALUES('${steam}'); UPDATE serve.policy SET epoch=2; SET LOCAL ROLE screenplay_chat_reader`);
      await request(resume(off, off.next), 409);
      const excluded = await request('demoId=demo&showEvents=0');
      assert.deepEqual(excluded.entries.filter((e: any) => e.type === 'chat').map((e: any) => e.chat.chat_id), ['typed-other']);
      await pool.query("RESET ROLE; INSERT INTO chat_fixture.withdrawn VALUES('demo'); SET LOCAL ROLE screenplay_chat_reader");
      assert.ok((await request('demoId=demo&showEvents=0')).entries.every((e: any) => e.type !== 'chat'));
      const beforeRevoke = await request('demoId=demo');
      const epochBeforeRevoke = await new PgTranscriptCatalog(pool, syntheticFixtureAuthority(pool)).policy();
      await pool.query('RESET ROLE; REVOKE SELECT ON serve.player_chat FROM screenplay_chat_reader; SET LOCAL ROLE screenplay_chat_reader');
      assert.equal(await catalog.chatsAvailable(), false);
      assert.equal(await new PgTranscriptCatalog(pool, syntheticFixtureAuthority(pool)).policy(), epochBeforeRevoke, 'ACL revocation does not bump privacy epoch');
      await request(`token=${encodeURIComponent(beforeRevoke.token)}`, 409);
      const ungranted = await request('demoId=demo');
      assert.equal(ungranted.chats_available, false);
      assert.ok(ungranted.entries.some((e: any) => e.type === 'voice'));
      assert.ok(ungranted.entries.some((e: any) => e.type === 'event'));
      await pool.query('RESET ROLE; DROP VIEW serve.player_chat; SET LOCAL ROLE screenplay_chat_reader');
      const legacy = await request('demoId=demo&showEvents=0');
      assert.equal(legacy.chats_available, false);
      assert.equal(legacy.events_available, true);
      assert.ok(legacy.entries.every((e: any) => e.type === 'voice'));
      assert.equal((await request('demoId=demo&showEvents=1')).entries[0].type, 'event');
    } finally {
      await app.close();
      await pool.query('ROLLBACK');
      await pool.end();
    }
  });

test('actual effective ACL fences every optional content relation without epoch changes or entry reads',
  { skip: !url, timeout: 30000 }, async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    const app = Fastify();
    app.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.statusCode : 500).send({ error: 'Unavailable' }));
    try {
      assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db, 'screenplay_chat');
      await pool.query('BEGIN');
      const names = ['gameplay_events', 'player_events', 'player_chat', 'gameplay_map_context', 'session_roster',
        'gameplay_kill_details', 'session_round_intervals', 'gameplay_weapon_details', 'gameplay_event_order',
        'player_event_memberships', 'player_event_sessions'];
      await pool.query(`CREATE SCHEMA serve; CREATE ROLE authority_fixture_reader;
        CREATE TABLE serve.policy(epoch bigint); INSERT INTO serve.policy VALUES(1);
        GRANT USAGE ON SCHEMA serve TO authority_fixture_reader;`);
      for (const name of names) await pool.query(`CREATE VIEW serve.${name} AS SELECT 1 AS synthetic`);
      await pool.query('GRANT SELECT ON ALL TABLES IN SCHEMA serve TO authority_fixture_reader; SET LOCAL ROLE authority_fixture_reader');
      const pgCatalog = new PgScreenplayCatalog(pool);
      let reads = 0;
      registerScreenplayRoutes(app, {
        contentAuthority: () => pgCatalog.contentAuthority(),
        entries: async () => { reads++; return []; }, texts: async () => [],
        credits: async () => ({ cast: [], map: null, recorded_at: null, order_by: 'name' }),
      }, {
        policy: async () => String((await pool.query('SELECT epoch FROM serve.policy')).rows[0].epoch),
        snapshot: async () => ({ snapshot_id: '12', expires_at: '2099-01-01T00:00:00Z' }), lines: async () => [],
      }, 'synthetic-authority-grants-secret-at-least32');
      for (const name of names) {
        const initial = await app.inject('/api/screenplay?demoId=synthetic');
        assert.equal(initial.statusCode, 200);
        const token = encodeURIComponent(initial.json().token), before = reads;
        const validate = () => app.inject('/api/screenplay/validate?token=' + token);
        assert.equal((await validate()).statusCode, 200);
        await pool.query(`RESET ROLE; REVOKE SELECT ON serve.${name} FROM authority_fixture_reader; SET LOCAL ROLE authority_fixture_reader`);
        assert.equal(String((await pool.query('SELECT epoch FROM serve.policy')).rows[0].epoch), '1');
        assert.equal((await validate()).statusCode, 409, name);
        assert.equal((await app.inject('/api/screenplay?token=' + token)).statusCode, 409, name);
        assert.equal((await app.inject('/api/screenplay/credits?token=' + token)).statusCode, 409, name);
        assert.equal(reads, before, 'authority check never reads entries');
        assert.equal((await app.inject('/api/screenplay?demoId=synthetic')).statusCode, 200, 'fresh query can use reduced capabilities');
        await pool.query(`RESET ROLE; GRANT SELECT ON serve.${name} TO authority_fixture_reader; SET LOCAL ROLE authority_fixture_reader`);
      }
      // Column-only grants can authorize explicitly selected detail fields even
      // though has_table_privilege(...,'SELECT') stays false throughout.
      await pool.query('RESET ROLE; REVOKE SELECT ON serve.gameplay_kill_details FROM authority_fixture_reader; GRANT SELECT(synthetic) ON serve.gameplay_kill_details TO authority_fixture_reader; SET LOCAL ROLE authority_fixture_reader');
      const columnToken = (await app.inject('/api/screenplay?demoId=synthetic')).json().token;
      assert.equal((await pool.query("SELECT has_table_privilege(current_user,'serve.gameplay_kill_details','SELECT') AS readable")).rows[0].readable, false);
      await pool.query('SELECT synthetic FROM serve.gameplay_kill_details');
      await pool.query('RESET ROLE; REVOKE SELECT(synthetic) ON serve.gameplay_kill_details FROM authority_fixture_reader; SET LOCAL ROLE authority_fixture_reader');
      assert.equal((await app.inject('/api/screenplay/validate?token=' + encodeURIComponent(columnToken))).statusCode, 409);
    } finally { await app.close(); await pool.query('ROLLBACK'); await pool.end(); }
  });
