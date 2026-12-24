import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {PgScreenplayCatalog} from '../src/screenplay-catalog.js';

const url=process.env.SCREENPLAY_PLAYER_EVENTS_TEST_DATABASE_URL;
test('combat enrichment demo fences preserve exact protected pairs, history and NULL/zero facts', {skip:!url,timeout:30000},async()=>{
  const source=new URL(url!);
  assert.equal(source.pathname,'/screenplay_player_events','Use the disposable synthetic PostgreSQL fixture');
  const name='combat_details_'+randomBytes(6).toString('hex'), role=name+'_reader';
  const admin=new Pool({connectionString:url,max:1});
  let db:Pool|undefined,reader:Pool|undefined,created=false;
  const statements:{sql:string;values:unknown[]}[]=[];
  const selected=[{demo:'a',id:'first'},{demo:'b',id:'second'},{demo:'c',id:'shared'}];
  const events=selected.map((k,i)=>({demo_id:k.demo,event_id:k.id,kind:'player_death',source_ordinal:i+1,demo_time_ms:i,participants:[]}));
  const fake={query:async(sql:string,values:unknown[]=[])=>{
    if(sql.includes('has_table_privilege'))return {rows:[{present:false}]};
    if(sql.includes('entries AS'))return {rows:selected.map((k,i)=>({...k,session:'s',time:i,ordinal:i+1,type:'event'}))};
    if(sql.includes('SELECT event_id,demo_id,source_ordinal,kind'))return {rows:structuredClone(events)};
    if(sql.includes('serve.gameplay_weapon_details')||sql.includes('serve.gameplay_kill_details'))statements.push({sql,values});
    return {rows:[]};
  }};
  await new PgScreenplayCatalog(fake as any,fake.query).entries('12',{},undefined,false,3);
  assert.equal(statements.length,2);
  try {
    await admin.query(`CREATE DATABASE ${name}`);created=true;
    source.pathname='/'+name;
    db=new Pool({connectionString:source.toString(),max:1});
    await db.query(`CREATE SCHEMA catalog;CREATE SCHEMA serve;
      CREATE TABLE catalog.snapshots(snapshot_id bigint PRIMARY KEY,expires_at timestamptz);
      INSERT INTO catalog.snapshots VALUES(11,NULL),(12,NULL),(13,now()-interval '1 day');
      CREATE TABLE catalog.gameplay_revisions(gameplay_revision_id bigint PRIMARY KEY,demo_id text,valid_from bigint,valid_to bigint);
      INSERT INTO catalog.gameplay_revisions VALUES(1,'a',11,NULL),(2,'b',11,NULL),(3,'c',11,12),(4,'c',12,NULL);
      CREATE TABLE catalog.gameplay_events(gameplay_revision_id bigint,event_id text,kind text,actor text,target text,
        kill_detail text,death_flags_known boolean,weapon_log_classname text,weapon_icon text,weapon_def_index int);
      INSERT INTO catalog.gameplay_events VALUES
        (1,'first','player_death','actor-a','target-a','backstab',true,'bat','bat',0),
        (1,'second','player_death','actor-a','target-a','headshot',true,'unrequested','unrequested',1),
        (2,'second','player_feign_death','actor-b','target-b',NULL,false,NULL,NULL,NULL),
        (2,'first','player_death','actor-b','target-b',NULL,true,'unrequested','unrequested',2),
        (3,'shared','player_death','actor-c','target-c','headshot',true,'old','old',1),
        (4,'shared','player_death','actor-c','target-c','backstab',true,'new','new',851),
        (1,'spawn','player_spawn','actor-a',NULL,NULL,NULL,NULL,NULL,NULL);
      CREATE TABLE catalog.withdrawn(demo_id text);CREATE TABLE catalog.excluded(steam_id text);
      CREATE VIEW serve.gameplay_events WITH(security_barrier=true) AS
        SELECT s.snapshot_id,g.demo_id,e.event_id,e.kind FROM catalog.snapshots s
        JOIN catalog.gameplay_revisions g ON g.valid_from<=s.snapshot_id AND(g.valid_to IS NULL OR g.valid_to>s.snapshot_id)
        JOIN catalog.gameplay_events e USING(gameplay_revision_id)
        WHERE(s.expires_at IS NULL OR s.expires_at>clock_timestamp())
          AND NOT EXISTS(SELECT FROM catalog.withdrawn w WHERE w.demo_id=g.demo_id)
          AND NOT EXISTS(SELECT FROM catalog.excluded x WHERE x.steam_id=e.actor OR x.steam_id=e.target);`);
    for(const [file,view] of [['019_combat_round_projection.sql','gameplay_kill_details'],['020_combat_weapons.sql','gameplay_weapon_details']]){
      const migration=await readFile(new URL('../../../db/'+file,import.meta.url),'utf8');
      const start=migration.indexOf('CREATE OR REPLACE VIEW serve.'+view);
      assert.ok(start>=0);
      await db.query(migration.slice(start,migration.indexOf(';',start)+1));
    }
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic-only'`);
    await db.query(`GRANT USAGE ON SCHEMA serve TO ${role};GRANT SELECT ON serve.gameplay_weapon_details,serve.gameplay_kill_details TO ${role}`);
    source.username=role;source.password='synthetic-only';
    reader=new Pool({connectionString:source.toString(),max:1,options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c jit=off'});
    assert.equal((await reader.query('SELECT current_user AS role')).rows[0].role,role);
    const rows=(r:any[])=>r.map(v=>JSON.stringify(v)).sort();
    const compare=async(snapshot='12')=>{
      const outputs=[];
      for(const {sql,values} of statements){
        const legacy=sql.replace(' AND demo_id=ANY($2::text[])','');assert.notEqual(legacy,sql);
        const args=[snapshot,...values.slice(1)];
        const before=(await reader!.query(legacy,args)).rows,after=(await reader!.query(sql,args)).rows;
        assert.deepEqual(rows(after),rows(before));outputs.push(after);
      }
      return outputs;
    };
    const current=await compare();assert.equal(current[0].length,3);
    assert.equal(current[0].find(r=>r.demo_id==='a').weapon_def_index,0);
    assert.equal(current[0].find(r=>r.demo_id==='b').weapon_icon,null);
    assert.equal(current[0].find(r=>r.demo_id==='c').weapon_log_classname,'new');
    assert.equal((await compare('11'))[0].find(r=>r.demo_id==='c').weapon_log_classname,'old');
    assert.equal((await compare('13'))[0].length,0);
    for(const identity of ['actor-a','target-a']){
      await db.query('INSERT INTO catalog.excluded VALUES($1)',[identity]);
      assert.equal((await compare())[0].some(r=>r.demo_id==='a'),false);
      await db.query('DELETE FROM catalog.excluded');
    }
    await db.query("INSERT INTO catalog.withdrawn VALUES('b')");
    assert.equal((await compare())[0].some(r=>r.demo_id==='b'),false);
    await db.query("UPDATE catalog.snapshots SET expires_at=now()-interval '1 day' WHERE snapshot_id=12");
    assert.equal((await compare())[0].length,0);
    await assert.rejects(reader.query('SELECT * FROM catalog.gameplay_events'),{code:'42501'});
    await db.query(`REVOKE SELECT ON serve.gameplay_weapon_details FROM ${role}`);
    await assert.rejects(reader.query(statements[0].sql,statements[0].values),{code:'42501'});
  } finally {
    await reader?.end();await db?.end();
    if(created)await admin.query(`DROP DATABASE ${name}`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);await admin.end();
  }
});
