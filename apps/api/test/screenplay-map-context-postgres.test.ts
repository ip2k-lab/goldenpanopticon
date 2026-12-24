import { test } from 'node:test';
import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import Fastify from 'fastify';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
const url = process.env.SCREENPLAY_CONTEXT_TEST_DATABASE_URL;
/** The caller owns the disposable container; this test removes its schemas and role. */
test('real009 API: grants, snapshots, actor/target/assist exclusions and withdrawals',
  { skip: !url, timeout: 30000 }, async () => {
    const app = Fastify();
    const owner = new pg.Pool({ connectionString: url, max: 1 });
    const role = `screenplay_context_reader_${process.pid}`;
    const group = `screenplay_context_group_${process.pid}`;
    // Authenticate as the restricted reader on EVERY connection. Pool.query removes
    // clients on query errors, so a one-time SET ROLE on an owner pool is unsafe.
    const readerUrl = new URL(url!);
    readerUrl.username = role;
    readerUrl.password = 'synthetic-reader-only';
    const reader = new pg.Pool({ connectionString: readerUrl.href, max: 1,
      options: '-c default_transaction_read_only=on -c statement_timeout=5000' });
    const legacy = new pg.Pool({ connectionString: url, max: 1 });
    let ownsSchemas = false, ownsRole = false, ownsGroup = false;
    const identity = async () => {
      const row = (await reader.query(`SELECT current_user=$1::name AS current_reader,
        session_user=$1::name AS authenticated_reader,pg_backend_pid() AS pid,
        (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
        (SELECT count(*)::int FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)) AS memberships`, [role])).rows[0];
      assert.equal(row.current_reader, true);
      assert.equal(row.authenticated_reader, true);
      assert.equal(row.superuser, false);
      return row;
    };
    try {
      assert.equal((await owner.query('SELECT current_database() AS db')).rows[0].db, 'screenplay_context');
      const schemas = (await owner.query("SELECT to_regnamespace('catalog') AS catalog,to_regnamespace('serve') AS serve")).rows[0];
      assert.equal(schemas.catalog, null); assert.equal(schemas.serve, null);
      const dir = process.env.SCREENPLAY_CONTEXT_SCHEMA_DIR ?? resolve('../../db');
      const files = (await readdir(dir)).filter((name) => /^\d{3}_.*\.sql$/.test(name)).sort();
      assert.ok(files.includes('026_checkpoint_labels.sql'), 'Supply the current catalog through 026');
      ownsSchemas = true;
      for (const file of files) await owner.query(await readFile(resolve(dir, file), 'utf8'));
      await owner.query(`
        INSERT INTO catalog.snapshots(expires_at) VALUES(now()+interval '1 day');
        INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES('synthetic-demo','synthetic-digest',1,'{}');
        INSERT INTO catalog.clips(revision_id,clip_id,steam_id,recorded_at,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source,source_ordinal,round_number,demo_time_ms) VALUES
        (1,'cue','76561198000000001','2026-01-01','Ready','synthetic.wav',1000,44,repeat('a',64),'corroborated','{}',0,1,500),
        (1,'own','76561198000000000','2026-01-01','Go','synthetic.wav',1000,44,repeat('a',64),'corroborated','{}',1,1,1000);
        INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES('synthetic-demo','synthetic-gameplay',1,'synthetic-parser',1,1);
        INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,demo_time_ms,recorded_at,actor_steam_id,actor_identity_status,target_steam_id,target_identity_status,participants,assist_status,location_basis,x,y,z) VALUES
        (1,'synthetic-event',0,'player_death',750,'2026-01-01','76561198000000000','corroborated','76561198000000003','corroborated','[{"role":"assist","steam_id":"76561198000000002","identity_status":"corroborated","handle":"Synthetic assist"}]','present','player_entity_sendprops',0,0,0);
        INSERT INTO catalog.map_context_revisions(demo_id,digest,context_generation,gameplay_revision_id,valid_from,method_revision,manifest_sha256,bsp_sha256,map_hash_hex,entity_lump_sha256,bsp_version,map_revision) VALUES
        ('synthetic-demo',repeat('d',64),1,1,1,'bsp-world-rays-v1',repeat('e',64),repeat('a',64),repeat('b',32),repeat('c',64),20,1);
        INSERT INTO catalog.map_context_events(context_revision_id,gameplay_revision_id,event_id,environment_value,environment_confidence,landmark_index,landmark_distance_units,landmark_confidence,evidence_rule,sky_rays,blocked_rays,missing_rays,floor_distance_units) VALUES
        (1,1,'synthetic-event','EXT',0.85,0,120,0.55,'direct_overhead_sky',9,0,0,48);
      `);
      await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic-reader-only' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`); ownsRole = true;
      await owner.query(`GRANT USAGE ON SCHEMA serve TO ${role}; GRANT SELECT ON serve.clips,serve.words,serve.snapshots,serve.policy,serve.gameplay_events,serve.gameplay_event_order TO ${role}`);
      assert.equal((await identity()).memberships, 0);
      // Reproduce the old harness failure in this synthetic DB, before granting009:
      // an expected SQL denial destroys the SET ROLE connection in Pool.query.
      await legacy.query(`SET ROLE ${role}`);
      assert.equal((await legacy.query('SELECT current_user=$1::name AS reader', [role])).rows[0].reader, true);
      await assert.rejects(legacy.query('SELECT * FROM catalog.map_context_events'), { code: '42501' });
      const diagnosis = (await legacy.query(`SELECT current_user=$1::name AS restricted,
        has_table_privilege($1::name,'serve.gameplay_map_context','SELECT') AS role_select,
        has_table_privilege('serve.gameplay_map_context','SELECT') AS session_select`, [role])).rows[0];
      assert.deepEqual(diagnosis, { restricted: false, role_select: false, session_select: true });
      console.log('Synthetic diagnosis: owner pool lost SET ROLE after expected SQL error; reader grant=false, replacement owner access=true; no privilege cache.');
      const catalog = new PgScreenplayCatalog(reader);
      registerScreenplayRoutes(app,catalog,new PgTranscriptCatalog(reader,syntheticFixtureAuthority(reader)),'synthetic-context-public-route-secret');
      const publicContext = async () => {
        const response = await app.inject('/api/screenplay?demoId=synthetic-demo&limit=100');
        assert.equal(response.statusCode,200,response.body);
        return response.json().events.find((event: any) => event.event_id === 'synthetic-event');
      };
      const page = (snapshot = '1', steamId?: string) => catalog.entries(snapshot,
        steamId ? { steamId, sides: true } : { demoId: 'synthetic-demo' }, undefined, false, 100);
      const context = async (snapshot = '1', steamId?: string) => (await page(snapshot, steamId)).find((e) => e.type === 'event');
      assert.equal(await catalog.mapContextAvailable(), false);
      let entry = await context(); assert.ok(entry?.type === 'event'); assert.equal(entry.event.map_context, null);
      await owner.query(`GRANT SELECT ON serve.gameplay_map_context TO ${role}`);
      for (const steam of [undefined, '76561198000000000', '76561198000000002']) {
        entry = await context('1', steam); assert.ok(entry?.type === 'event');
        assert.equal(entry.event.map_context?.landmark_index, 0);
        assert.equal(entry.event.map_context?.context_status, 'estimated');
      }
      // Each scalar array contains a real key, but no requested tuple exists.
      // Check raw restricted-query rows too, before the caller's defensive map.
      const mispaired = await (catalog as any).contexts('1',[
        {demo_id:'synthetic-demo',event_id:'missing-event'},
        {demo_id:'missing-demo',event_id:'synthetic-event'},
      ],async (sql: string,values: unknown[]) => {
        const result = await reader.query(sql,values);
        assert.equal(result.rows.length,0,'scalar key bounds cannot create cross-product contexts');
        return result;
      });
      assert.equal(mispaired.size,0);
      assert.equal((await publicContext()).map_context?.landmark_index,0,'actual public route retains estimated context');
      // Optional context cannot supply or erase actor-location evidence. The
      // event survives a missing location and receives exactly null context.
      await owner.query('UPDATE catalog.gameplay_events SET x=NULL,y=NULL,z=NULL,location_basis=NULL');
      entry = await context(); assert.ok(entry?.type === 'event');
      assert.ok('x' in entry.event);
      assert.equal(entry.event.x,null); assert.equal(entry.event.y,null); assert.equal(entry.event.z,null);
      assert.equal(entry.event.map_context,null);
      assert.equal((await publicContext()).map_context,null,'actual public route retains missing context as null');
      await owner.query("UPDATE catalog.gameplay_events SET x=0,y=0,z=0,location_basis='player_entity_sendprops'");
      entry = await context(); assert.ok(entry?.type === 'event');
      assert.ok('x' in entry.event);
      assert.equal(entry.event.x,0); assert.equal(entry.event.y,0); assert.equal(entry.event.z,0);
      assert.equal(entry.event.map_context?.landmark_index,0);

      let priorPid = (await identity()).pid;
      await assert.rejects(reader.query('SELECT * FROM catalog.map_context_events'), { code: '42501' });
      assert.notEqual((await identity()).pid, priorPid, 'Pool replaces the rejected client; login remains restricted');
      // Read-only transaction or view permission denial must both preserve identity.
      await assert.rejects(reader.query('DELETE FROM serve.gameplay_map_context'));
      assert.equal((await identity()).memberships, 0);
      await owner.query(`REVOKE SELECT ON serve.gameplay_map_context FROM ${role}`);
      assert.equal((await owner.query("SELECT has_table_privilege($1::name,'serve.gameplay_map_context','SELECT') AS allowed", [role])).rows[0].allowed, false);
      assert.equal(await catalog.mapContextAvailable(), false);
      entry = await context(); assert.ok(entry?.type === 'event'); assert.equal(entry.event.map_context, null);
      priorPid = (await identity()).pid;
      await assert.rejects(reader.query('SELECT * FROM serve.gameplay_map_context'), { code: '42501' });
      assert.notEqual((await identity()).pid, priorPid);
      assert.equal(await catalog.mapContextAvailable(), false);
      entry = await context(); assert.ok(entry?.type === 'event'); assert.equal(entry.event.map_context, null);
      // A remaining inherited grant is real access, not a cached direct grant.
      await owner.query(`CREATE ROLE ${group} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`); ownsGroup = true;
      await owner.query(`GRANT SELECT ON serve.gameplay_map_context TO ${group}; GRANT ${group} TO ${role} WITH INHERIT TRUE`);
      assert.equal((await identity()).memberships, 1);
      assert.equal(await catalog.mapContextAvailable(), true);
      entry = await context(); assert.ok(entry?.type === 'event'); assert.ok(entry.event.map_context);
      await owner.query(`REVOKE ${group} FROM ${role}`);
      assert.equal((await identity()).memberships, 0);
      assert.equal(await catalog.mapContextAvailable(), false);
      entry = await context(); assert.ok(entry?.type === 'event'); assert.equal(entry.event.map_context, null);
      await owner.query(`GRANT SELECT ON serve.gameplay_map_context TO ${role}`);
      await owner.query(`
        INSERT INTO catalog.snapshots(expires_at) VALUES(now()+interval '1 day');
        UPDATE catalog.map_context_revisions SET valid_to=2;
        INSERT INTO catalog.map_context_revisions(demo_id,digest,context_generation,gameplay_revision_id,valid_from,method_revision,manifest_sha256,bsp_sha256,map_hash_hex,entity_lump_sha256,bsp_version,map_revision) VALUES
          ('synthetic-demo',repeat('f',64),2,1,2,'bsp-world-rays-v1',repeat('e',64),repeat('a',64),repeat('b',32),repeat('c',64),20,1);
        INSERT INTO catalog.map_context_events(context_revision_id,gameplay_revision_id,event_id,environment_value,environment_confidence,landmark_index,landmark_distance_units,landmark_confidence,evidence_rule,sky_rays,blocked_rays,missing_rays,floor_distance_units) VALUES
          (2,1,'synthetic-event','INT',0.75,1,100,0.5,'roof_and_eight_blocked_diagonals',0,9,0,48);
        INSERT INTO catalog.snapshots(expires_at) VALUES(now()+interval '1 day');
        UPDATE catalog.map_context_revisions SET valid_to=3 WHERE context_revision_id=2;
      `);
      for (const [snapshot, generation, environment, index] of [['1', '1', 'EXT', 0], ['2', '2', 'INT', 1]] as const) {
        entry = await context(snapshot); assert.ok(entry?.type === 'event');
        assert.equal(entry.event.map_context?.context_generation, generation);
        assert.equal(entry.event.map_context?.environment_value, environment);
        assert.equal(entry.event.map_context?.landmark_index, index);
      }
      entry = await context('3'); assert.ok(entry?.type === 'event'); assert.equal(entry.event.map_context, null);
      for (const steam of ['76561198000000000', '76561198000000002', '76561198000000003']) {
        await owner.query('INSERT INTO catalog.excluded_speakers VALUES($1)', [steam]);
        for (const snapshot of ['1', '2', '3'])
          assert.equal(await context(snapshot), undefined, 'An excluded participant suppresses all retained/current event and context rows');
        await owner.query('DELETE FROM catalog.excluded_speakers');
      }
      await owner.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('own')");
      for (const snapshot of ['1', '2', '3']) assert.equal((await page(snapshot)).length, 0);
      assert.equal((await identity()).memberships, 0);
      console.log('Restricted LOGIN reader: reconnect identity, direct/inherited revoke, two retained context generations, unknown current context, all-role optouts and withdrawals PASS.');
    } finally {
      await app.close();
      await reader.end();
      await legacy.end();
      if (ownsSchemas) await owner.query('ROLLBACK; DROP SCHEMA IF EXISTS serve CASCADE; DROP SCHEMA IF EXISTS catalog CASCADE');
      if (ownsRole) await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      if (ownsGroup) await owner.query(`DROP OWNED BY ${group}; DROP ROLE ${group}`);
      await owner.end();
    }
  });
