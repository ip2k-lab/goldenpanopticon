import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import { NATIVE_HYDRATION_SQL } from '../src/screenplay-native-hydration.js';
import { sourceHydrationQuery } from '../src/screenplay-read-model-build.js';
import { LEGACY_NATIVE_HYDRATION_SQL } from './native-hydration-legacy.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import { HttpError, tokens } from '../src/catalog.js';
import { PgScreenplayCatalog, type Entry } from '../src/screenplay-catalog.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { isPlayerAction, playerActionRoles } from '../src/screenplay-player-events.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';
import { readOnlyNoJitQuery } from '../src/database-pool.js';

const url = process.env.SCREENPLAY_PLAYER_EVENTS_TEST_DATABASE_URL;
const steam = '76561198000000000', other = '76561198000000001';
const secret = 'synthetic-native-sql-secret-at-least-32-characters';
const id = (n: number) => n.toString(16).padStart(64, '0');
const originalKinds = ['player_healed','player_hurt','player_builtobject','player_carryobject','player_dropobject','player_teleported','player_stunned'] as const;
const touchKinds = ['controlpoint_starttouch','controlpoint_endtouch'] as const;
const oldRegistry = '2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3';
const newRegistry = '359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232';
const native = (entries: Entry[]) => entries.flatMap(e => e.type === 'event' && isPlayerAction(e.event) ? [e.event] : []);

// Empty disposable DB ONLY. Owner and independently authenticated reader use
// separate connections. Cleanup removes only this synthetic fixture schema/role.
test('real012+013: original7/touch provenance, mixed chronology, scopes, retained snapshots, policy and grants',
  { skip: !url, timeout: 240000 }, async () => {
    // A configured PG run MUST load the actual final catalog migration. Missing013
    // fails before connecting; no fake view, optional fallback or missing-file skip.
    const db = new URL('../../../db/', import.meta.url);
    const touches = await readFile(new URL('013_controlpoint_touches.sql', db), 'utf8');
    assert.equal(createHash('sha256').update(touches).digest('hex'), '0c52a9e2322a62fa04254a3f29fe82b7298591c52b917d0b56ba2582c31d65e5',
      'Overlay catalog FINAL428186bf actual013 before running the combined reader fixture');
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    const client = await pool.connect();
    const role = `screenplay_native_${randomBytes(6).toString('hex')}`;
    const password = randomBytes(24).toString('hex');
    const writer = role + '_writer';
    let readerPool: pg.Pool | undefined;
    let fixtureCommitted = false;
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    app.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.statusCode : 500).send({ error: String(error) }));
    try {
      assert.equal((await client.query('SELECT current_database() AS db')).rows[0].db, 'screenplay_player_events');
      assert.equal((await client.query("SELECT to_regnamespace('catalog') AS catalog,to_regnamespace('serve') AS serve")).rows[0].catalog, null);
      assert.equal((await client.query("SELECT to_regnamespace('serve') AS serve")).rows[0].serve, null);
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL TIME ZONE 'UTC'");
      for (const name of (await readdir(db)).filter(n => /^00[1-9]_.*\.sql$/.test(n)).sort()) {
        const sql = await readFile(new URL(name, db), 'utf8');
        await client.query(sql.replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, ''));
      }
      // Before registry integration, root may export this exact contract file to task scratch.
      const migration = await readFile(process.env.SCREENPLAY_PLAYER_EVENTS_MIGRATION_FILE ?? new URL('012_player_events.sql', db), 'utf8');
      assert.equal(createHash('sha256').update(migration).digest('hex'), '8f2d22862f7163aa7d935ceb92f6f2bf04c2032ff5ad02cdbd48ae7721ebc6dd',
        'Use the reviewed migration at registry-projection 1c3037cf, without edits');
      await client.query(migration.replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, ''));
      await client.query(touches.replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, ''));
      // Native events share the current protected gameplay DTO during mixed hydration.
      for (const name of ['015_condition_rises.sql','016_condition_revision_seals.sql','026_checkpoint_labels.sql']) {
        const sql = await readFile(new URL(name, db), 'utf8');
        await client.query(sql.replace(/^BEGIN;\s*/, '').replace(/COMMIT;\s*$/, ''));
      }
      await client.query(`
        INSERT INTO catalog.snapshots(snapshot_id,expires_at) OVERRIDING SYSTEM VALUE VALUES(11,NULL),(12,NULL);
        INSERT INTO catalog.revisions(revision_id,demo_id,digest,valid_from,manifest) OVERRIDING SYSTEM VALUE VALUES
          (1,'alpha','synthetic-alpha',11,'{}'),(2,'z-early','synthetic-zero',11,'{}'),
          (3,'a-late','synthetic-late',11,'{}'),(4,'unknown','synthetic-unknown',11,'{}'),
          (5,'old-policy','synthetic-old-policy',11,'{}');
        INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,recorded_at,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,map,round_number,demo_time_ms,identity_state,source,source_ordinal) VALUES
          (1,'voice-safe','Synthetic patient','${steam}','2026-01-02','Synthetic speech','synthetic.wav',1000,44,repeat('a',64),'cp_synthetic',1,50,'corroborated','{}',1),
          (1,'voice-unverified','UNVERIFIED MUST NOT NAME ACTOR','${other}','2026-01-02','Synthetic cue','synthetic.wav',1000,44,repeat('a',64),'cp_synthetic',1,60,'userinfo_only','{}',2),
          (1,'voice-main','UNVERIFIED MUST NOT NAME ACTOR','${other}','2026-01-02','Synthetic speech','synthetic.wav',1000,44,repeat('a',64),'cp_synthetic',1,300,'userinfo_only','{}',5),
          (1,'voice-future','Synthetic later healer','${other}','2026-01-02','Synthetic speech','synthetic.wav',1000,44,repeat('a',64),'cp_synthetic',1,700,'corroborated','{}',12);
        INSERT INTO catalog.gameplay_revisions(gameplay_revision_id,demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) OVERRIDING SYSTEM VALUE
          VALUES(1,'alpha','synthetic-gameplay',11,'synthetic',1,1);
        INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,demo_time_ms,demo_tick,time_basis,recorded_at,recorded_at_basis,map,actor_steam_id,actor_handle,actor_identity_status,team,player_class,actor_context_basis)
          VALUES(1,'rich-spawn',8,'player_spawn',500,50,'server_info_interval_per_tick','2026-01-02','source.session_at_listing','cp_synthetic','${steam}','Synthetic patient','corroborated','RED','engineer','game_event');
        CREATE SCHEMA native_fixture;
        CREATE TABLE native_fixture.chat(snapshot_id bigint,demo_id text,chat_id text,source_ordinal int,demo_time_ms bigint,demo_tick bigint,round_number int,round_time_ms bigint,recorded_at timestamptz,map text,steam_id text,handle text,channel text,is_dead boolean,text text);
        INSERT INTO native_fixture.chat VALUES(12,'alpha','typed',6,400,40,1,400,'2026-01-02','cp_synthetic','${steam}','Synthetic patient','team',false,'<script>synthetic text</script>');
        CREATE VIEW serve.player_chat AS SELECT * FROM native_fixture.chat;
      `);
      const registry = (await client.query('SELECT descriptor_sha256,native_name,roles,registry_sha256 FROM catalog.player_event_registry')).rows;
      assert.equal(registry.length, 9);
      assert.ok(registry.every(r => r.registry_sha256 === newRegistry));
      for (const [revision, demo, speech, recorded] of [[1,'alpha',1,'2026-01-01'],[2,'z-early',2,'2026-01-01'],[3,'a-late',3,'2026-01-03'],[4,'unknown',4,null],[5,'old-policy',5,'2026-01-04']] as const) {
        await client.query(`INSERT INTO catalog.player_event_revisions(player_event_revision_id,demo_id,digest,generation,extractor_revision,extractor_sha256,registry_sha256,speech_revision_id,recorded_at,recorded_at_basis,valid_from)
          OVERRIDING SYSTEM VALUE VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9,11)`,
          [revision,demo,id(revision),`sha256:${id(50)}`,id(50),revision === 2 || revision === 5 ? oldRegistry : newRegistry,speech,recorded,recorded ? 'source.session_at_listing' : null]);
        const kinds = revision === 1 ? [...originalKinds,...touchKinds] : revision === 5 ? [...originalKinds] : ['player_healed'];
        const times = [100,200,450,550,600,650,750,800,850];
        for (const [index, kind] of kinds.entries()) {
          const descriptor = registry.find(r => r.native_name === kind)!;
          const participants = descriptor.roles.map((role: string, i: number) => ({ role,steam_id:i === 0 ? steam : other,
            identity_status:'corroborated',handle:'PRIVATE STORED HANDLE',evidence:'PRIVATE STORED EVIDENCE',
            area:7,index:8,player:9,userid:10,raw:'PRIVATE TOUCH RAW',text:'PRIVATE FREE TEXT' }));
          await client.query(`INSERT INTO catalog.player_events(player_event_revision_id,event_id,source_ordinal,descriptor_sha256,demo_tick,demo_time_ms,time_basis,participants)
            VALUES($1,$2,$3,$4,$5,$6,'server_info_interval_per_tick',$7)`,
            [revision,id(index+1),index+3,descriptor.descriptor_sha256,revision === 4 ? '4294967295' : 40,revision === 4 ? '9007199254740991' : times[index],JSON.stringify(participants)]);
        }
      }
      for (const [touchIndex,kind] of touchKinds.entries()) {
        const descriptor = registry.find(r=>r.native_name===kind)!;
        const subject = {role:'subject',steam_id:steam,identity_status:'corroborated'};
        // A valid public shape cannot make old registry7 provenance eligible for
        // new touches. Only the actual013 view can authorize serving these names.
        await client.query(`INSERT INTO catalog.player_events(player_event_revision_id,event_id,source_ordinal,descriptor_sha256,demo_tick,demo_time_ms,time_basis,participants)
          VALUES(5,$1,$2,$3,40,$4,'server_info_interval_per_tick',$5)`,
          [id(8+touchIndex),10+touchIndex,descriptor.descriptor_sha256,800+50*touchIndex,JSON.stringify([subject])]);
        const invalid = [[],null,[null],[{...subject,role:'patient'}],[{...subject,steam_id:null}],
          [{...subject,steam_id:'76561197960265728'}],[subject,subject],[{...subject,role:'attacker'},subject]];
        for (const [i,participants] of invalid.entries()) {
          const ordinal = 200 + (kind === touchKinds[0] ? 0 : 20) + i;
          await client.query(`INSERT INTO catalog.player_events(player_event_revision_id,event_id,source_ordinal,descriptor_sha256,demo_tick,demo_time_ms,time_basis,participants)
            VALUES(1,$1,$2,$3,1,1,'server_info_interval_per_tick',$4)`,
            [id(ordinal),ordinal,descriptor.descriptor_sha256,JSON.stringify(participants)]);
        }
      }
      // A schema1-shaped/unregistered descriptor, incomplete role list and unverified
      // person all remain private under the real012 view, even with no current opt-outs.
      await client.query(`
        INSERT INTO catalog.player_event_descriptors VALUES(repeat('8',64),'player_spawn',ARRAY['subject'],true);
        INSERT INTO catalog.player_events SELECT 1,repeat('8',64),98,repeat('8',64),1,1,'server_info_interval_per_tick','[{"role":"subject","steam_id":"${steam}","identity_status":"corroborated"}]';
        INSERT INTO catalog.player_events SELECT 1,repeat('9',64),99,descriptor_sha256,1,1,'server_info_interval_per_tick','[{"role":"patient","steam_id":"${steam}","identity_status":"userinfo_only"},{"role":"healer","steam_id":"${other}","identity_status":"corroborated"}]' FROM catalog.player_event_registry WHERE native_name='player_healed';
        INSERT INTO catalog.player_events SELECT 1,repeat('7',64),97,descriptor_sha256,1,1,'server_info_interval_per_tick','[{"role":"patient","steam_id":"${steam}","identity_status":"corroborated"}]' FROM catalog.player_event_registry WHERE native_name='player_healed';
        INSERT INTO catalog.player_events SELECT 1,repeat('6',64),96,descriptor_sha256,1,1,'server_info_interval_per_tick','[{"role":"healer","steam_id":"${other}","identity_status":"corroborated"},{"role":"patient","steam_id":"${steam}","identity_status":"corroborated"}]' FROM catalog.player_event_registry WHERE native_name='player_healed';
        CREATE ROLE ${writer} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
        GRANT USAGE,CREATE ON SCHEMA catalog,serve TO ${writer};
        GRANT ALL ON ALL TABLES IN SCHEMA catalog TO ${writer};
        GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA catalog TO ${writer};
        GRANT SELECT ON ALL TABLES IN SCHEMA serve TO ${writer};
        ALTER TABLE catalog.player_events OWNER TO ${writer};
        CREATE ROLE ${role} LOGIN PASSWORD '${password}'; GRANT USAGE ON SCHEMA serve TO ${role}; GRANT SELECT ON ALL TABLES IN SCHEMA serve TO ${role};

      `);
      const canonicalNativeDefinition=(await client.query("SELECT pg_get_viewdef('serve.player_events'::regclass,true) AS definition")).rows[0].definition;
      const membership = await readFile(new URL('017_native_participant_membership.sql',db),'utf8');
      const applyMembership = () => client.query(membership.replace(/^--[^\n]*\nBEGIN;\s*/,'').replace(/COMMIT;\s*$/,''));
      await client.query(`SET LOCAL ROLE ${writer}`);
      assert.equal((await client.query('SELECT rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0].rolsuper,false);
      const epochBefore=(await client.query('SELECT epoch FROM catalog.privacy_policy')).rows[0].epoch;
      await applyMembership();
      await client.query('DELETE FROM catalog.player_event_participant_membership');
      await applyMembership();
      assert.equal((await client.query('SELECT epoch FROM catalog.privacy_policy')).rows[0].epoch,epochBefore,'lookup bootstrap and replay do not mutate policy');
      assert.equal((await client.query("SELECT pg_get_viewdef('serve.player_events'::regclass,true) AS definition")).rows[0].definition,canonicalNativeDefinition,'017 leaves the canonical native view unchanged');
      assert.deepEqual((await client.query(`SELECT DISTINCT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid IN ('catalog.player_event_participant_membership'::regclass,'serve.player_event_memberships'::regclass,'serve.player_event_sessions'::regclass)`)).rows,[{owner:writer}]);
      assert.equal((await client.query("SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid='catalog.sync_player_event_participant_membership()'::regprocedure")).rows[0].owner,writer);
      // Invoker trigger updates, key cascades and deletes work as the actual
      // nonsuperuser writer; rollback restores the fixture before reader tests.
      await client.query('SAVEPOINT writer_trigger');
      const triggerId=id(501),movedId=id(502);
      await client.query(`INSERT INTO catalog.player_events SELECT player_event_revision_id,$1,501,descriptor_sha256,demo_tick,demo_time_ms,time_basis,$2 FROM catalog.player_events WHERE player_event_revision_id=1 AND event_id=$3`,[triggerId,JSON.stringify([{role:'patient',steam_id:steam,identity_status:'corroborated'},{role:'healer',steam_id:steam,identity_status:'corroborated'}]),id(1)]);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM catalog.player_event_participant_membership WHERE event_id=$1',[triggerId])).rows[0].n,1,'two roles for the same identity create one lookup key');
      await client.query('UPDATE catalog.player_events SET event_id=$1,participants=$2 WHERE player_event_revision_id=1 AND event_id=$3',[movedId,JSON.stringify([{role:'patient',steam_id:other,identity_status:'corroborated'}]),triggerId]);
      assert.deepEqual((await client.query('SELECT steam_id,event_id FROM catalog.player_event_participant_membership WHERE event_id=ANY($1::text[]) ORDER BY event_id',[[triggerId,movedId]])).rows,[{steam_id:other,event_id:movedId}]);
      await client.query('DELETE FROM catalog.player_events WHERE player_event_revision_id=1 AND event_id=$1',[movedId]);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM catalog.player_event_participant_membership WHERE event_id=$1',[movedId])).rows[0].n,0);
      await client.query('ROLLBACK TO SAVEPOINT writer_trigger');
      await client.query('RESET ROLE');
      await client.query(`GRANT SELECT ON serve.player_event_memberships,serve.player_event_sessions TO ${role}`);
      await client.query('COMMIT');
      fixtureCommitted = true;
      const readerUrl = new URL(url!); readerUrl.username = role; readerUrl.password = password;
      readerPool = new pg.Pool({connectionString:readerUrl.toString(),max:1,options:'-c statement_timeout=5000 -c max_parallel_workers_per_gather=0'});
      assert.equal((await readerPool.query('SELECT current_user AS name,session_user AS login')).rows[0].login,role);
      assert.equal((await readerPool.query('SELECT current_user AS name')).rows[0].name,role);
      const catalog = new PgScreenplayCatalog(readerPool), transcript = new PgTranscriptCatalog(readerPool, syntheticFixtureAuthority(readerPool));
      let lookupChecks=0,navigationChecks=0;
      const assertLookupParity = async () => {
        if (!await catalog.playerEventsAvailable()) return;
        // These whole-view comparisons exist only here. Compiling them costs far
        // more than running them, and can pass the 5 s limit on a slow runner.
        const columns='snapshot_id,demo_id,event_id,source_ordinal,native_name,demo_tick,demo_time_ms,time_basis,recorded_at,recorded_at_basis,participants';
        for(const snapshot of ['11','12'])for(const speaker of [steam,other,'76561198000000002']){
          const before=`SELECT ${columns} FROM serve.player_events WHERE snapshot_id=$1 AND participants @> jsonb_build_array(jsonb_build_object('steam_id',$2::text))`;
          const after=`SELECT ${columns} FROM serve.player_event_memberships WHERE snapshot_id=$1 AND participant_steam_id=$2::text`;
          assert.equal((await readOnlyNoJitQuery(readerPool!,`SELECT count(*)::int AS differences FROM ((${before} EXCEPT ALL ${after}) UNION ALL (${after} EXCEPT ALL ${before})) difference`,[snapshot,speaker])).rows[0].differences,0);lookupChecks++;
        }
        assert.equal((await readOnlyNoJitQuery(readerPool!,`WITH before_rows AS (SELECT DISTINCT snapshot_id,demo_id,recorded_at FROM serve.player_events),after_rows AS (SELECT * FROM serve.player_event_sessions)
          SELECT count(*)::int AS n FROM ((SELECT * FROM before_rows EXCEPT ALL SELECT * FROM after_rows) UNION ALL (SELECT * FROM after_rows EXCEPT ALL SELECT * FROM before_rows)) difference`,[])).rows[0].n,0);
      };
      const assertNavigationParity = async () => {
        for(const snapshot of ['11','12'])for(const scope of [{demoId:'alpha'},{steamId:steam,sides:true},{steamId:other,sides:true,day:'2026-01-02'}])for(const showEvents of [false,true]){
          const reference=await (catalog as any).page(snapshot,scope,undefined,false,100,'screenplay',showEvents,true,false,true,undefined,false,false);
          assert.deepEqual(await (catalog as any).page(snapshot,scope,undefined,false,100,'screenplay',showEvents),reference,'optional lookup and original native membership have the same full ordered rows');
          for(const [key,reverse] of [[undefined,false],...(reference.length?[[reference[1]??reference[0],false],[reference[1]??reference[0],true]]:[])] as const){
            const rows=await catalog.entries(snapshot,scope,key as any,reverse as boolean,4,false,showEvents);
            rows.splice(3);if(reverse)rows.reverse();
            const page=await catalog.entriesPage(snapshot,scope,key as any,reverse as boolean,3,showEvents);
            assert.deepEqual(page.entries,rows);
            assert.equal(page.previous,rows.length?await catalog.exists(snapshot,scope,rows[0].key,true,showEvents):false);
            assert.equal(page.next,rows.length?await catalog.exists(snapshot,scope,rows.at(-1)!.key,false,showEvents):false);navigationChecks++;
            assert.ok(page.entries.every(e=>!Object.keys(e.key).some(k=>k.startsWith('navigation_'))),'private bounds never enter cursors or responses');
          }
        }
      };
      // Prove disjoint actor/target/assist selection against the original OR
      // over actual public rows, including same-person role overlaps and NULLs.
      const overlapCases=[[steam,steam,steam],[steam,other,steam],[other,other,steam],[null,steam,null]];
      for(const [index,[actor,target,assist]] of overlapCases.entries()){
        await client.query(`INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,demo_time_ms,demo_tick,time_basis,recorded_at,recorded_at_basis,map,actor_steam_id,actor_handle,actor_identity_status,target_steam_id,target_handle,target_identity_status,actor_is_world,participants,assist_status)
          VALUES(1,$1,$2,'player_death',500,50,'server_info_interval_per_tick','2026-01-02','source.session_at_listing','cp_synthetic',$3,$4,$5,$6,'Synthetic target','corroborated',$7,$8,$9)`,
          ['overlap-'+index,501+index,actor,actor?'Synthetic actor':null,actor?'corroborated':null,target,actor===null,JSON.stringify(assist?[{role:'assist',steam_id:assist,identity_status:'corroborated',handle:'Synthetic assist'}]:[]),assist?'present':'none']);
      }
      for(const snapshot of ['11','12'])for(const speaker of [steam,other]){
        const scope="snapshot_id=$1 AND event_id LIKE 'overlap-%'";
        const assist="participants @> jsonb_build_array(jsonb_build_object('steam_id',$2::text))";
        const original=`SELECT event_id FROM serve.gameplay_events WHERE ${scope} AND (actor_steam_id=$2 OR target_steam_id=$2 OR ${assist})`;
        const disjoint=`SELECT event_id FROM serve.gameplay_events WHERE ${scope} AND actor_steam_id=$2 UNION ALL SELECT event_id FROM serve.gameplay_events WHERE ${scope} AND target_steam_id=$2 AND actor_steam_id IS DISTINCT FROM $2 UNION ALL SELECT event_id FROM serve.gameplay_events WHERE ${scope} AND ${assist} AND actor_steam_id IS DISTINCT FROM $2 AND target_steam_id IS DISTINCT FROM $2`;
        assert.equal((await readerPool.query(`SELECT count(*)::int AS n FROM ((${original} EXCEPT ALL (${disjoint})) UNION ALL ((${disjoint}) EXCEPT ALL ${original})) differences`,[snapshot,speaker])).rows[0].n,0);
      }
      assert.equal((await readerPool.query("SELECT count(*)::int AS n FROM serve.gameplay_events WHERE snapshot_id=12 AND event_id LIKE 'overlap-%'")).rows[0].n,4,'overlap oracle must exercise visible rows');
      await assertNavigationParity();
      await client.query("DELETE FROM catalog.gameplay_events WHERE gameplay_revision_id=1 AND event_id LIKE 'overlap-%'");
      await assertLookupParity();await assertNavigationParity();
      const privateOids=(await client.query("SELECT 'catalog.player_event_participant_membership'::regclass::oid AS relation,'catalog.sync_player_event_participant_membership()'::regprocedure::oid AS function")).rows[0];
      assert.equal((await readerPool.query("SELECT has_table_privilege(current_user,$1::oid,'SELECT') AS readable",[privateOids.relation])).rows[0].readable,false);
      assert.equal((await readerPool.query("SELECT has_function_privilege(current_user,$1::oid,'EXECUTE') AS executable",[privateOids.function])).rows[0].executable,false);
      await assert.rejects(readerPool.query('SELECT * FROM catalog.player_event_participant_membership'),{code:'42501'});
      // A forged private lookup key cannot authorize a new public participant.
      await client.query('INSERT INTO catalog.player_event_participant_membership VALUES($1,1,$2)',['76561198000000002',id(1)]);
      await assertLookupParity();
      await client.query('DELETE FROM catalog.player_event_participant_membership WHERE steam_id=$1',['76561198000000002']);
      // Optional helper grants fall back to the original public selector without
      // changing cursor bounds or dropping any enabled native events.
      const lookupScope={steamId:steam,sides:true};
      const withLookup=await catalog.entriesPage('12',lookupScope,undefined,false,3,true);
      await client.query(`REVOKE SELECT ON serve.player_event_memberships,serve.player_event_sessions FROM ${role}`);
      assert.deepEqual(await catalog.entriesPage('12',lookupScope,undefined,false,3,true),withLookup);
      await client.query(`GRANT SELECT ON serve.player_event_memberships,serve.player_event_sessions TO ${role}`);
      let raced=false;
      const racingPool={query:async (...args:any[])=>{
        const result=await (readerPool!.query as any).apply(readerPool,args);
        if(!raced&&typeof args[0]==='string'&&args[0].includes('navigation_entries AS')){
          raced=true;await client.query(`REVOKE SELECT ON serve.player_events FROM ${role}`);
        }
        return result;
      }} as unknown as pg.Pool;
      try {
        await assert.rejects(new PgScreenplayCatalog(racingPool, racingPool.query.bind(racingPool)).entriesPage('12',lookupScope,undefined,false,3,true),
          (error:any)=>error instanceof HttpError&&error.statusCode===409,'grant loss between membership and hydration must not return stale cursor bounds');
        assert.equal(raced,true);
      } finally {await client.query(`GRANT SELECT ON serve.player_events TO ${role}`);}
      registerScreenplayRoutes(app,catalog,transcript,secret);
      const request = async (query: string, status = 200) => {
        const response = await app.inject(`/api/screenplay?${query}`);
        assert.equal(response.statusCode,status,response.body);
        return response.json();
      };
      const resume = (page: any, cursor: string) => `limit=1&token=${encodeURIComponent(page.token)}&cursor=${encodeURIComponent(cursor)}`;
      const entryIds = (entries: any[]) => entries.map(e => e.event?.event_id ?? e.chat?.chat_id ?? e.line?.clip_id);
      const all = await request('demoId=alpha');
      const expected = ['voice-safe','voice-unverified',id(1),id(2),'voice-main','typed',id(3),'rich-spawn',id(4),id(5),id(6),'voice-future',id(7),id(8),id(9)];
      assert.deepEqual(entryIds(all.entries),expected);
      assert.equal(all.total_entries, expected.length);
      const assertTotal = async (snapshot: string, demoId: string) => {
        await assertLookupParity();
        for (const showEvents of [true, false]) {
          const entries = await catalog.entries(snapshot,{demoId},undefined,false,100,false,showEvents);
          const first=await catalog.entriesPage(snapshot,{demoId},undefined,false,2,showEvents);
          if(first.entries.length) {
            assert.equal(first.total,entries.length,'bounded page carries exact protected session size before LIMIT');
            assert(!('demo_total' in first.entries[0].key),'membership count is never part of a signed page key');
          }
          assert.equal(await catalog.totalEntries(snapshot,{demoId},showEvents), entries.length,
            'count matches public membership including policy, history, chats and event toggle');
        }
      };
      for (const snapshot of ['11','12']) await assertTotal(snapshot,'alpha');
      assert.equal(all.events.length,10,'nine native actions plus one rich gameplay row; schema1 is never duplicated');
      assert.equal(all.events.find((e: any) => e.kind === 'player_spawn').player_class,'engineer');
      assert.equal(all.entries.find((e: any) => e.type === 'chat').chat.text,'<script>synthetic text</script>');
      const healed = all.events.find((e: any) => e.kind === 'player_healed');
      assert.deepEqual(healed.participants,[{role:'patient',steam_id:steam,handle:'Synthetic patient'},{role:'healer',steam_id:other,handle:null}]);
      assert.equal(healed.recorded_at,'2026-01-01T00:00:00.000Z');
      assert.deepEqual(Object.keys(healed).sort(),['event_id','demo_id','source_ordinal','kind','demo_tick','demo_time_ms','time_basis','recorded_at','recorded_at_basis','participants'].sort());
      assert.ok(!JSON.stringify(all).includes('PRIVATE STORED'));
      const stunned = all.events.find((e: any) => e.kind === 'player_stunned');
      assert.equal(stunned.participants[1].handle,'Synthetic later healer');
      const subjectPage = await request(`demoId=alpha&steamId=${steam}`);
      assert.deepEqual(subjectPage.events.filter((e:any)=>touchKinds.includes(e.kind)).map((e:any)=>e.kind), [...touchKinds]);
      for (const touch of all.events.filter((e:any)=>touchKinds.includes(e.kind))) {
        assert.deepEqual(touch.participants,[{role:'subject',steam_id:steam,handle:'Synthetic patient'}]);
        assert.deepEqual(Object.keys(touch).sort(),Object.keys(healed).sort());
        assert.equal(touch.demo_tick,40);
        assert.ok(!JSON.stringify(touch).includes('PRIVATE'));
      }
      const scoped = await request(`demoId=alpha&steamId=${other}`);
      assert.deepEqual(scoped.events.map((e: any) => e.kind),['player_healed','player_hurt','player_teleported','player_stunned']);
      const keys = await catalog.entries('12',{day:'2026-01-02'},undefined,false,100);
      assert.ok(keys.length > 0 && keys.every(e => e.key.session === '2026-01-01 00:00:00.000000'), 'day membership does not change the full session minimum');
      const zero = await request('demoId=z-early');
      assert.equal(zero.lines.length,0); assert.equal(zero.events[0].recorded_at,'2026-01-01T00:00:00.000Z');
      assert.ok(zero.events[0].participants.every((p: any) => p.handle === null),'no cross-demo handle join');
      const chronological = await catalog.entries('12',{steamId:other},undefined,false,100);
      assert.ok(chronological.findIndex(e => e.key.demo === 'z-early') < chronological.findIndex(e => e.key.demo === 'a-late'));
      const unknown = (await catalog.entries('12',{demoId:'unknown'},undefined,false,100))[0];
      assert.equal(unknown.key.session,'9999');
      assert.equal(unknown.type === 'event' && unknown.event.demo_time_ms,Number.MAX_SAFE_INTEGER);
      assert.ok(!(await request('day=2026-01-01')).events.some((e: any) => e.demo_id === 'unknown'));
      // Bounded forward pages, stable repeat/backtracking and event-off filtering before paging.
      for (const show of [true,false]) {
        let page = await request(`demoId=alpha&limit=1&showEvents=${show ? 1 : 0}`);
        assert.equal(page.previous,null);
        const total = page.total_entries;
        assert.equal(total, show ? expected.length : 5);
        const collected = entryIds(page.entries);
        for (let count=0; page.next; count++) {
          assert.ok(count < 20,'cursor must progress');
          const before = page;
          page = await request(resume(before,before.next));
          assert.deepEqual((await request(resume(before,before.next))).entries,page.entries);
          assert.deepEqual((await request(resume(page,page.previous))).entries,before.entries);
          assert.equal(page.entries.length,1,'no event-only empty page when events hidden');
          collected.push(...entryIds(page.entries));
          assert.equal(page.total_entries,total);
        }
        assert.deepEqual(collected,show ? expected : ['voice-safe','voice-unverified','voice-main','typed','voice-future']);
      }
      // Real-shape late-page locator: rank permitted keys once, not cursor walks.
      await client.query(`INSERT INTO catalog.revisions(revision_id,demo_id,digest,valid_from,manifest)
        OVERRIDING SYSTEM VALUE VALUES(99,'locator-large','synthetic-locator',12,'{}');
        INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,recorded_at,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,demo_time_ms,identity_state,source,source_ordinal)
        SELECT 99,'locator-'||lpad(i::text,4,'0'),'Synthetic subject','${steam}','2026-01-02','Synthetic line','synthetic.wav',1000,44,repeat('a',64),i*1000,'corroborated','{}',i FROM generate_series(1,225) i`);
      for (const [target,index,first,length] of [['locator-0001',0,'locator-0001',100],['locator-0150',1,'locator-0101',100],['locator-0225',2,'locator-0201',25]] as const) {
        const located = await request(`demoId=locator-large&clipId=${target}&limit=100`);
        assert.equal(located.page_index,index);
        assert.equal(located.entries.length,length);
        assert.equal(located.lines[0].clip_id,first);
        assert.ok(located.lines.some((line:any)=>line.clip_id===target));
        assert.equal(located.located_clip_id,target);
      }
      await request('demoId=alpha&clipId=locator-0150',404);
      for (const showEvents of [true,false]) {
        const reference=await catalog.entries('12',{demoId:'alpha'},undefined,false,100,false,showEvents);
        const target=reference.findIndex(e=>e.type==='voice'&&e.line.clip_id==='voice-future');
        const sought=await request(`demoId=alpha&clipId=voice-future&limit=3&showEvents=${showEvents?1:0}`);
        assert.equal(sought.page_index,Math.floor(target/3));
        assert.deepEqual(entryIds(sought.entries),reference.slice(Math.floor(target/3)*3,Math.floor(target/3)*3+3).map(e=>e.key.id));
      }
      const historical = await catalog.entries('11',{demoId:'alpha'},undefined,false,100);
      assert.deepEqual(native(historical).map(e=>e.event_id),Object.keys(playerActionRoles).map((_,i)=>id(i+1)));
      for (const snapshot of ['11','12']) for (const speaker of [steam,other]) {
        const scopedTouches = native(await catalog.entries(snapshot,{demoId:'alpha',steamId:speaker,sides:true},undefined,false,100))
          .filter(e=>touchKinds.includes(e.kind as typeof touchKinds[number]));
        assert.deepEqual(scopedTouches.map(e=>e.kind),speaker === steam ? [...touchKinds] : [],
          `${snapshot}: touch scope matches the sole subject, not nearby speech or free-form actor text`);
      }
      const currentNative = native(await catalog.entries('12',{demoId:'alpha'},undefined,false,100));
      const nativeParams = ['12', currentNative.map(e=>e.demo_id), currentNative.map(e=>e.event_id)];
      const legacyHydrated = (await readerPool.query(LEGACY_NATIVE_HYDRATION_SQL,nativeParams)).rows;
      const pageHydrated = (await readerPool.query(NATIVE_HYDRATION_SQL,nativeParams)).rows;
      const canonicalHydrated = (rows: any[]) => rows.sort((a,b)=>a.demo_id.localeCompare(b.demo_id)||a.event_id.localeCompare(b.event_id));
      assert.deepEqual(canonicalHydrated(pageHydrated), canonicalHydrated(legacyHydrated),
        'bounded materialization preserves every event field and participant role/order/prior public handle');

      // The pushed key fence remains a tuple filter, including duplicates,
      // missing keys and keys paired with a different demo. It must never
      // turn the independent demo/event arrays into a cross product.
      for (const params of [
        ['12', [], []],
        ['12', ['missing-demo'], [currentNative[0].event_id]],
        ['12', ['alpha','alpha','missing-demo'], [currentNative[0].event_id,currentNative[0].event_id,currentNative[1].event_id]],
        ['12', ['alpha','z-early'], ['missing-event',currentNative[0].event_id]],
      ]) {
        const bounded: pg.QueryResultRow[] = (await readerPool.query(NATIVE_HYDRATION_SQL,params)).rows;
        const reference: pg.QueryResultRow[] = (await readerPool.query(LEGACY_NATIVE_HYDRATION_SQL,params)).rows;
        assert.deepEqual(canonicalHydrated(bounded),canonicalHydrated(reference));
      }

      // The independent prefilter may find alpha/id(1) while the requested
      // pairs are alpha/id(2), z-early/id(1). Only the final zipped fence can
      // discard that otherwise permitted row. IDs deliberately repeat across
      // demos, and unequal arrays exercise unnest's NULL padding both ways.
      for (const [demos,eventIds,expected] of [
        [['alpha','z-early'],[id(2),id(1)],[['alpha',id(2)],['z-early',id(1)]]],
        [['alpha','z-early','alpha'],[id(1),id(1),id(1)],[['alpha',id(1)],['z-early',id(1)]]],
        [['alpha','z-early'],[id(2)],[['alpha',id(2)]]],
        [['alpha'],[id(2),id(1)],[['alpha',id(2)]]],
      ] as const) {
        for (const snapshot of ['11','12']) {
          const params=[snapshot,demos,eventIds];
          const bounded=canonicalHydrated((await readerPool.query(NATIVE_HYDRATION_SQL,params)).rows);
          assert.deepEqual(bounded.map(r=>[r.demo_id,r.event_id]),expected);
          assert.deepEqual(bounded,canonicalHydrated((await readerPool.query(LEGACY_NATIVE_HYDRATION_SQL,params)).rows));
        }
      }
      assert.deepEqual((await readerPool.query(NATIVE_HYDRATION_SQL,['999',['alpha'],[id(1)]])).rows,[],
        'native key prefilter cannot authorize an absent snapshot');


      assert.deepEqual(native(historical), currentNative, 'repeated snapshots keep original event IDs and clocks');
      for (const snapshot of ['11','12']) {
        const old = native(await catalog.entries(snapshot,{demoId:'old-policy'},undefined,false,100));
        assert.deepEqual(old.map(e=>e.kind), [...originalKinds], 'exact old registry pin remains readable for original7');
        assert.deepEqual(old.map(e=>e.event_id), originalKinds.map((_,i)=>id(i+1)));
        const off = await catalog.entries(snapshot,{demoId:'alpha'},undefined,false,100,false,false);
        assert.equal(native(off).length,0,'both retained snapshots exclude touches before paging');
      }
      // A current binding can traverse a retained snapshot with its original stream key.
      const bound = tokens(secret).read<any>(all.token);
      const rich = historical.find(e=>e.key.type==='event')!;
      const oldToken = tokens(secret).sign({...bound,snapshot:'11'});
      const oldCursor = tokens(secret).sign({bound:{...bound,snapshot:'11'},mode:'screenplay',key:rich.key,reverse:false});
      assert.equal((await request(`token=${encodeURIComponent(oldToken)}&cursor=${encodeURIComponent(oldCursor)}`)).events[0].kind,'player_carryobject');
      // Exercise the builder's actual named-query adapter on one authenticated
      // client across RO/RR transactions. A cached plan must never cache rows.
      const preparedClient=await readerPool.connect();
      try {
        const query=sourceHydrationQuery(preparedClient);
        const backend=(await preparedClient.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const read=async(params:unknown[])=>{
          await preparedClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          try {
            await preparedClient.query("SET LOCAL jit=off; SET LOCAL statement_timeout='5s'");
            const settings=(await query("SELECT pg_backend_pid() AS pid,current_setting('transaction_read_only') AS ro,current_setting('transaction_isolation') AS isolation,current_setting('jit') AS jit")).rows[0];
            assert.deepEqual(settings,{pid:backend,ro:'on',isolation:'repeatable read',jit:'off'});
            const rows=canonicalHydrated((await query(NATIVE_HYDRATION_SQL,params)).rows);
            assert.deepEqual(rows,canonicalHydrated((await preparedClient.query(NATIVE_HYDRATION_SQL,params)).rows));
            await preparedClient.query('COMMIT');
            return rows;
          } catch(error) {await preparedClient.query('ROLLBACK');throw error;}
        };
        for(const params of [nativeParams,['12',['alpha'],[id(1)]],['11',['z-early'],[id(1)]],
          ['12',['alpha','z-early'],[id(2),id(1)]],['12',[],[]],nativeParams,
          ['12',['alpha','z-early','alpha'],[id(1),id(1),id(1)]],['999',['alpha'],[id(1)]]])await read(params);
        const cached=(await preparedClient.query("SELECT statement,generic_plans+custom_plans AS uses FROM pg_prepared_statements WHERE name='screenplay-native-hydration'")).rows;
        assert.equal(cached.length,1);assert.equal(cached[0].statement,NATIVE_HYDRATION_SQL);assert.equal(Number(cached[0].uses),8);
        assert.equal((await preparedClient.query('SELECT count(*)::int AS n FROM pg_prepared_statements')).rows[0].n,1,
          'ordinary statements are not named by the builder adapter');
        const params=['12',['alpha'],[id(1)]];
        await client.query(`INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source,demo_time_ms,source_ordinal)
          VALUES(1,'prepared-handle','Prepared first',$1,'synthetic.wav',1,44,repeat('a',64),'corroborated','{}',99,2)`,[steam]);
        assert.equal((await read(params))[0].participants[0].handle,'Prepared first');
        await client.query("UPDATE catalog.clips SET speaker_name='Prepared changed' WHERE clip_id='prepared-handle'");
        assert.equal((await read(params))[0].participants[0].handle,'Prepared changed');
        for(const excluded of [steam,other]) {
          await client.query('INSERT INTO catalog.excluded_speakers VALUES($1)',[excluded]);
          assert.deepEqual(await read(params),[],'each party exclusion applies to a reused plan');
          await client.query('DELETE FROM catalog.excluded_speakers WHERE steam_id=$1',[excluded]);
          assert.equal((await read(params)).length,1);
        }
        await client.query("UPDATE catalog.clips SET withdrawn=true WHERE clip_id='prepared-handle'");
        assert.deepEqual(await read(params),[],'whole-demo withdrawal applies to a reused plan');
        await client.query("DELETE FROM catalog.clips WHERE clip_id='prepared-handle'");
        assert.equal((await read(params)).length,1);
        await client.query("UPDATE catalog.snapshots SET expires_at=now()-interval '1 second' WHERE snapshot_id=12");
        assert.deepEqual(await read(params),[],'snapshot expiry applies to a reused plan');
        await client.query('UPDATE catalog.snapshots SET expires_at=NULL WHERE snapshot_id=12');
        await client.query(`REVOKE SELECT ON serve.player_events FROM ${role}`);
        await assert.rejects(()=>read(params),{code:'42501'});
        await client.query(`GRANT SELECT ON serve.player_events TO ${role}`);
        assert.equal((await read(params)).length,1);
      } finally {preparedClient.release();}
      const owner = async (sql: string, values?: unknown[]) => {
        await client.query(sql,values);
      };
      // A demo-wide fence must still select only requested event keys and choose
      // the exact prior public handle, including C-collated ID and NULL ties.
      const tieRows = [
        ['tie-z','Tie Z',80,5,'corroborated'],
        ['tie-a','Tie A',80,5,'corroborated'],
        ['tie-null','Null ordinal',80,null,'corroborated'],
        ['tie-future','Future',101,9,'corroborated'],
        ['tie-blank','   ',90,9,'corroborated'],
        ['tie-unverified','Unverified',99,9,'userinfo_only'],
      ];
      for (const [clip,name,time,ordinal,identity] of tieRows)
        await owner(`INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source,demo_time_ms,source_ordinal)
          VALUES(2,$1,$2,$3,'synthetic.wav',1,44,repeat('a',64),$4,'{}',$5,$6)`,
          [clip,name,steam,identity,time,ordinal]);
      const duplicateRoles = [{role:'patient',steam_id:steam,identity_status:'corroborated'},
        {role:'healer',steam_id:steam,identity_status:'corroborated'}];
      await owner('UPDATE catalog.player_events SET participants=$1 WHERE player_event_revision_id=2',[JSON.stringify(duplicateRoles)]);
      const tieParams = ['12',['z-early'],[id(1)]];
      const tieNew = (await readerPool.query(NATIVE_HYDRATION_SQL,tieParams)).rows;
      const tieOld = (await readerPool.query(LEGACY_NATIVE_HYDRATION_SQL,tieParams)).rows;
      assert.deepEqual(tieNew,tieOld);
      assert.equal(tieNew.length,1,'materializing the demo never adds unrequested keys');
      assert.deepEqual(tieNew[0].participants,[{role:'patient',steam_id:steam,handle:'Tie A'},
        {role:'healer',steam_id:steam,handle:'Tie A'}],'same SteamID in distinct roles retains both roles and exact as-of handle');
      await owner('DELETE FROM catalog.clips WHERE revision_id=2');
      await owner('UPDATE catalog.player_events SET participants=$1 WHERE player_event_revision_id=2',
        [JSON.stringify([{...duplicateRoles[0]},{...duplicateRoles[1],steam_id:other}])]);
      // Every represented role suppresses the whole event in retained snapshots.
      // Verify each human role, including touch subject, exists before exclusion;
      // then compare exact remaining events under BOTH provenance families/snapshots.
      for (const excluded of [steam,other]) {
        const before = new Map<string, ReturnType<typeof native>>();
        for (const snapshot of ['11','12']) for (const demo of ['alpha','old-policy']) {
          const rows = native(await catalog.entries(snapshot,{demoId:demo},undefined,false,100));
          before.set(`${snapshot}:${demo}`,rows);
          if (demo === 'alpha') assert.deepEqual(rows.filter(e=>touchKinds.includes(e.kind as typeof touchKinds[number])).map(e=>e.kind), [...touchKinds]);
        }
        await owner('INSERT INTO catalog.excluded_speakers VALUES($1)',[excluded]);
        if (excluded===steam) await request('demoId=locator-large&clipId=locator-0150',404);
        for (const snapshot of ['11','12']) for (const demo of ['alpha','old-policy']) {
          await assertTotal(snapshot,demo);
          const expected = before.get(`${snapshot}:${demo}`)!.filter(e=>e.participants.every(p=>p.steam_id!==excluded));
          assert.deepEqual(native(await catalog.entries(snapshot,{demoId:demo},undefined,false,100)), expected,
            `${snapshot}/${demo}: whole event removed for every represented role`);
          for (const speaker of [steam,other]) {
            const scoped = native(await catalog.entries(snapshot,{demoId:demo,steamId:speaker,sides:true},undefined,false,100));
            assert.deepEqual(scoped,expected.filter(e=>e.participants.some(p=>p.steam_id===speaker)),
              `${snapshot}/${demo}: any-role speaker scope obeys whole-event opt-out`);
          }
        }
        await request(`token=${encodeURIComponent(all.token)}`,409);
        await owner('DELETE FROM catalog.excluded_speakers');
      }
      await owner("UPDATE catalog.player_event_descriptors SET reviewed=false WHERE native_name='player_healed'");
      assert.ok(native(await catalog.entries('11',{demoId:'alpha'},undefined,false,100)).every(e=>e.kind!=='player_healed'));
      await assertTotal('11','alpha');
      await owner("UPDATE catalog.player_event_descriptors SET reviewed=true WHERE native_name='player_healed'");
      await owner(`REVOKE SELECT ON serve.player_events FROM ${role}`);
      assert.equal(await catalog.playerEventsAvailable(),false);
      const denied = await request('demoId=alpha');
      assert.equal(denied.events_available,true,'rich gameplay remains available');
      assert.ok(!denied.events.some((e:any)=>Object.hasOwn(playerActionRoles,e.kind)));
      assert.ok(denied.entries.some((e:any)=>e.type==='chat'));
      await owner(`GRANT SELECT ON serve.player_events TO ${role}`);
      assert.equal((await request('demoId=z-early')).events.length,1,'grant is discovered fresh on the next request');
      for (const table of ['player_events','player_event_revisions','player_event_registry_provenance'])
        await assert.rejects(()=>readerPool!.query(`SELECT * FROM catalog.${table}`),{code:'42501'});
      await owner("UPDATE catalog.player_event_descriptors SET native_name='private_changed_name' WHERE native_name='player_healed'");
      assert.equal((await request('demoId=z-early')).events.length,0,'registry mutation suppresses events');
      await owner("UPDATE catalog.player_event_descriptors SET native_name='player_healed' WHERE native_name='private_changed_name'");
      await owner(`INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source)
        VALUES(5,'old-withdrawal-probe','Synthetic subject','${steam}','synthetic.wav',1,44,repeat('a',64),'corroborated','{}')`);
      for (const mechanism of ['ledger','flag']) {
        await owner(mechanism === 'ledger'
          ? "INSERT INTO catalog.withdrawals VALUES('voice-safe',now()),('old-withdrawal-probe',now())"
          : "UPDATE catalog.clips SET withdrawn=true WHERE clip_id IN ('voice-safe','old-withdrawal-probe')");
        for (const snapshot of ['11','12']) for (const demo of ['alpha','old-policy']) {
          await assertTotal(snapshot,demo);
          assert.equal(native(await catalog.entries(snapshot,{demoId:demo},undefined,false,100)).length,0,
            `${mechanism}: historical withdrawal suppresses original7 and all9 including touch subject`);
          for (const speaker of [steam,other])
            assert.equal(native(await catalog.entries(snapshot,{demoId:demo,steamId:speaker,sides:true},undefined,false,100)).length,0,
              `${mechanism}: retained any-role speaker scope cannot restore a withdrawn demo`);
        }
        await owner(mechanism === 'ledger' ? 'DELETE FROM catalog.withdrawals' : 'UPDATE catalog.clips SET withdrawn=false');
      }
      await owner('DROP VIEW serve.player_events CASCADE');
      assert.equal(await catalog.playerEventsAvailable(),false);
      const absent = await request('demoId=alpha');
      assert.ok(absent.entries.some((e:any)=>e.type==='voice') && absent.entries.some((e:any)=>e.type==='chat'));
      assert.equal(absent.events.length,1); assert.equal(absent.events[0].kind,'player_spawn');
      console.log(JSON.stringify({lookupChecks,navigationChecks}));
    } finally {
      await app.close();
      await readerPool?.end();
      await client.query('ROLLBACK');
      if (fixtureCommitted) {
        await client.query('DROP SCHEMA IF EXISTS serve CASCADE; DROP SCHEMA IF EXISTS catalog CASCADE');
        await client.query(`DROP OWNED BY ${role}; DROP ROLE ${role}; DROP OWNED BY ${writer}; DROP ROLE ${writer}`);
      }
      client.release(); await pool.end();
    }
  });
