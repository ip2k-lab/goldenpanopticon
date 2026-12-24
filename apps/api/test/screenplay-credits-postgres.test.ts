import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { credits } from '../src/screenplay-credits.js';
const url = process.env.CREDITS_TEST_DATABASE_URL;
test('credits from protected views retain quiet players, filter withdrawals and order known ticks', {skip:!url}, async () => {
  const pool = new pg.Pool({connectionString:url,max:1});
  try {
    assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db,'screenplay');
    await pool.query(`BEGIN;
      CREATE SCHEMA serve; CREATE SCHEMA fixture;
      CREATE TABLE fixture.roster(snapshot_id bigint,demo_id text,steam_id text,first_seen_handle text);
      CREATE TABLE fixture.excluded(steam_id text); CREATE TABLE fixture.blocked(demo_id text);
      CREATE VIEW serve.session_roster AS SELECT r.* FROM fixture.roster r WHERE NOT EXISTS (SELECT FROM fixture.excluded x WHERE x.steam_id=r.steam_id) AND NOT EXISTS (SELECT FROM fixture.blocked b WHERE b.demo_id=r.demo_id);
      CREATE TABLE fixture.events(snapshot_id bigint,demo_id text,demo_tick bigint,actor_steam_id text,actor_identity_status text,target_steam_id text,target_identity_status text,player_class text,participants jsonb);
      CREATE VIEW serve.gameplay_events AS SELECT e.* FROM fixture.events e WHERE NOT EXISTS (SELECT FROM fixture.excluded x WHERE x.steam_id IN (e.actor_steam_id,e.target_steam_id)) AND NOT EXISTS (SELECT FROM fixture.blocked b WHERE b.demo_id=e.demo_id);
      CREATE TABLE fixture.clips(snapshot_id bigint,demo_id text,steam_id text,map text,recorded_at timestamptz);
      CREATE VIEW serve.clips AS SELECT c.* FROM fixture.clips c WHERE NOT EXISTS (SELECT FROM fixture.blocked b WHERE b.demo_id=c.demo_id);
      INSERT INTO fixture.roster VALUES (12,'demo','76561198000000001','Quiet'),(12,'demo','76561198000000002','Actor'),(12,'demo','76561198000000003','Target'),(12,'demo','76561198000000004','Excluded'),(13,'demo','76561198000000005','Other snapshot');
      INSERT INTO fixture.excluded VALUES ('76561198000000004');
      INSERT INTO fixture.clips VALUES (12,'demo','76561198000000002','cp_synthetic','2026-01-01'),
        (12,'other','76561198000000001','cp_other','2026-01-01'),
        (13,'demo','76561198000000003','cp_synthetic','2026-01-01');
      INSERT INTO fixture.events VALUES
      (12,'demo',20,'76561198000000002','corroborated','76561198000000003','corroborated','soldier','[]'),
      (12,'demo',10,'76561198000000002','corroborated',null,null,'medic','[]'),
      (12,'demo',15,'76561198000000002','corroborated',null,null,'unknown','[]'),
      (13,'demo',1,'76561198000000001','corroborated',null,null,'spy','[]'),
      (12,'demo',-5,'76561198000000003','corroborated',null,null,'spy','[]'),
      (12,'demo',5,null,null,null,null,null,'[{"steam_id":"76561198000000003","identity_status":"corroborated"},{"steam_id":"76561198000000001","identity_status":"unresolved"}]'),
      (12,'demo',0,'76561198000000001','unresolved',null,null,'engineer','[]'),
      (12,'other',0,'76561198000000001','corroborated',null,null,'pyro','[]');
      -- Dense same-demo input repeats observations without changing their minima/classes.
      INSERT INTO fixture.events SELECT 12,'demo',20,'76561198000000002','corroborated',
        '76561198000000003','corroborated','soldier','[]'::jsonb FROM generate_series(1,10000);
      CREATE ROLE tf2_credits_test_reader NOLOGIN;
      GRANT USAGE ON SCHEMA serve TO tf2_credits_test_reader;
      GRANT SELECT ON ALL TABLES IN SCHEMA serve TO tf2_credits_test_reader;`);
    // Exact action hydration lookup is bounded by snapshot and paired demo/ID,
    // and must inherit the roster's exclusion and whole-demo withdrawal.
    const lookup = async (snapshot: string) => (await pool.query(
      `SELECT demo_id,steam_id,first_seen_handle FROM serve.session_roster
       WHERE snapshot_id=$1 AND (demo_id,steam_id) IN (SELECT * FROM unnest($2::text[],$3::text[]))
       ORDER BY steam_id`, [snapshot, ['demo','demo','demo','other'],
         ['76561198000000001','76561198000000004','76561198000000005','76561198000000002']] )).rows;
    assert.deepEqual((await lookup('12')).map(r => r.first_seen_handle), ['Quiet']);
    assert.deepEqual((await lookup('13')).map(r => r.first_seen_handle), ['Other snapshot']);
    await pool.query('SET LOCAL ROLE tf2_credits_test_reader');
    assert.equal((await pool.query('SELECT current_user AS role')).rows[0].role,'tf2_credits_test_reader');
    const result = await credits(pool,'12','demo');
    await pool.query('RESET ROLE');
    assert.deepEqual(result?.cast,[{steam_id:'76561198000000003',name:'Target',classes:['spy'],has_voice:false},{steam_id:'76561198000000002',name:'Actor',classes:['medic','soldier'],has_voice:true},{steam_id:'76561198000000001',name:'Quiet',classes:[],has_voice:false}]);
    assert.equal(result?.map,'cp_synthetic');
    await pool.query("INSERT INTO fixture.blocked VALUES ('demo')");
    assert.equal(await credits(pool,'12','demo'),undefined);
    assert.deepEqual(await lookup('12'), []);
  } finally { await pool.query('ROLLBACK'); await pool.end(); }
});
