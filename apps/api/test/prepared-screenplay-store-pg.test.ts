/** Synthetic disposable PostgreSQL acceptance experiment, not a serving implementation. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import pg from 'pg';
import Fastify from 'fastify';
import {PgScreenplayCatalog} from '../src/screenplay-catalog.js';
import {PgTranscriptCatalog} from '../src/transcript-catalog.js';
import {registerScreenplayRoutes} from '../src/screenplay.js';
import {tokens} from '../src/catalog.js';
import {PreparedScreenplayStore,preparedVersionKey} from '../src/prepared-screenplay-store.js';
import {withPreparedAuthority} from '../src/prepared-screenplay-authority.js';
import {prepareDemo,readPrepared} from './prepared-screenplay-proxy.js';
import {buildPreparedChunks,readPreparedPage,type PreparedPageBinding,type PreparedRow} from '../src/prepared-page-contract.js';
const url=process.env.CACHE_ACCEPTANCE_DATABASE_URL;
const actor='76561198000000000', target='76561198000000001', assist='76561198000000002';
test('durable generation-addressed store respects authority changes', {skip:!url,timeout:120000},async()=>{
 const owner=new pg.Pool({connectionString:url,max:1});
 const readerUrl=new URL(url!);readerUrl.username='cache_acceptance_reader';readerUrl.password='synthetic-reader-only';
 const reader=new pg.Pool({connectionString:readerUrl.href,max:2,options:'-c default_transaction_read_only=on -c statement_timeout=5000'});
 const app=Fastify({logger:false,ajv:{customOptions:{removeAdditional:false}}});
 try {
  assert.equal((await owner.query('SELECT current_database() db')).rows[0].db,'cache_acceptance');
  assert.equal((await owner.query("SELECT to_regnamespace('catalog') n")).rows[0].n,null,'must be an empty disposable database');
  const dir=resolve('../../db');
  for(const f of (await readdir(dir)).filter(x=>/^\d{3}_.*\.sql$/.test(x)).sort()) await owner.query(await readFile(resolve(dir,f),'utf8'));
  await owner.query(`
   INSERT INTO catalog.snapshots(expires_at) VALUES(now()+interval '1 day');
   INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES('synthetic-demo','synthetic-digest',1,'{}');
   INSERT INTO catalog.clips(revision_id,clip_id,steam_id,speaker_name,recorded_at,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source,source_ordinal,round_number,demo_time_ms) VALUES
   (1,'voice-canary','${actor}','Synthetic actor','2026-01-02T00:05:00Z','VOICE CANARY','synthetic.wav',1000,44,repeat('a',64),'corroborated','{}',1,1,1000),
   (1,'voice-safe','${target}','Synthetic target','2026-01-02T00:05:00Z','SAFE VOICE','synthetic.wav',1000,44,repeat('b',64),'corroborated','{}',2,1,2000);
   INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES('synthetic-demo','synthetic-gameplay',1,'synthetic-parser',1,1);
   INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,demo_time_ms,recorded_at,actor_steam_id,actor_handle,actor_identity_status,target_steam_id,target_handle,target_identity_status,participants,assist_status) VALUES
   (1,'combat-canary',3,'player_death',3000,'2026-01-02T00:05:00Z','${actor}','ACTOR CANARY','corroborated','${target}','TARGET CANARY','corroborated','[{"role":"assist","steam_id":"${assist}","identity_status":"corroborated","handle":"ASSIST CANARY"}]','present');
   INSERT INTO catalog.player_chat_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id,completeness) VALUES('synthetic-demo',repeat('c',64),1,'synthetic-parser',1,1,'complete');
   INSERT INTO catalog.player_chat_entries(chat_revision_id,chat_id,source_ordinal,demo_time_ms,recorded_at,steam_id,handle,channel,text) VALUES
   (1,'chat-canary',4,4000,'2026-01-02T00:05:00Z','${actor}','CHAT CANARY','global','CHAT CANARY');
   INSERT INTO catalog.session_roster(revision_id,steam_id,first_seen_handle) VALUES (1,'${actor}','Synthetic actor'),(1,'${target}','Synthetic target');
   CREATE ROLE cache_acceptance_reader LOGIN PASSWORD 'synthetic-reader-only' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
   GRANT USAGE ON SCHEMA serve TO cache_acceptance_reader;
   GRANT SELECT ON ALL TABLES IN SCHEMA serve TO cache_acceptance_reader;
  `);
  if(process.env.PREPARED_SYNTHETIC_SCALE==='1') await owner.query(`
   INSERT INTO catalog.clips(revision_id,clip_id,steam_id,speaker_name,recorded_at,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,identity_state,source,source_ordinal,round_number,demo_time_ms)
   SELECT 1,'synthetic-'||i,CASE i%3 WHEN 0 THEN $1 WHEN 1 THEN $2 ELSE $3 END,'Synthetic player','2026-01-02T00:05:00Z',
     array_to_string(array_fill('word'::text,ARRAY[1+(i%12)]),' '),
     'synthetic.wav',1000,44,repeat('d',64),'corroborated','{}',100+i,1,10000+i
   FROM generate_series(1,735) AS i`,[actor,target,assist]);
  if(process.env.PREPARED_SYNTHETIC_SCALE==='1') await owner.query(`
   INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status)
   SELECT 1,'synthetic-'||i,w,'word','{}',w*500,(w+1)*500,8000,8000,'aligned'
   FROM generate_series(1,735) i CROSS JOIN LATERAL generate_series(0,i%12) w`);
  await owner.query(`CREATE TABLE private_prepared_screenplays (
    cache_key text PRIMARY KEY, expires_at timestamptz NOT NULL, body bytea NOT NULL, checksum text NOT NULL)`);
  const c=new PgScreenplayCatalog(reader), t=new PgTranscriptCatalog(reader);
  // Compare the isolated chunk contract to actual protected PostgreSQL catalog
  // keyset reads; these values are synthetic and never served as a cache.
  for(const showEvents of [true,false]) {
   const binding:PreparedPageBinding={dumpSha256:'a'.repeat(64),snapshot:'1',snapshotExpires:'2099-01-01T00:00:00Z',policyEpoch:'1',contentAuthority:'synthetic',demoId:'synthetic-demo',showEvents,projection:'full',sourceRevision:'synthetic'};
   const canonical=(entry:any):PreparedRow=>{
    const {key,...value}=entry;
    if(value.type==='voice'){const {audio_path,...line}=value.line;value.line=line;}
    return JSON.parse(JSON.stringify({key,value}));
   };
   const all:PreparedRow[]=[];let cursor:PreparedRow['key']|undefined;
   for(;;){
    const page=await c.entriesPage('1',{demoId:'synthetic-demo'},cursor,false,250,showEvents,false);
    all.push(...page.entries.map(canonical));
    if(!page.next)break;
    cursor=page.entries.at(-1)!.key;
   }
   const built=buildPreparedChunks(binding,all);
   for(const limit of [100,250]){
    cursor=undefined;
    for(;;){
     const dynamic=await c.entriesPage('1',{demoId:'synthetic-demo'},cursor,false,limit,showEvents,false);
     const prepared=await readPreparedPage(built.manifestJson,built.manifestSha256,binding,async i=>built.chunks[i],cursor,false,limit);
     assert.deepEqual(prepared.entries,dynamic.entries.map(canonical));
     assert.equal(prepared.previous,dynamic.previous);assert.equal(prepared.next,dynamic.next);
     if(!dynamic.next)break;
     cursor=dynamic.entries.at(-1)!.key;
    }
    if(all.length>limit){
     const at=all[Math.min(all.length-1,limit+10)].key;
     const dynamic=await c.entriesPage('1',{demoId:'synthetic-demo'},at,true,limit,showEvents,false);
     const prepared=await readPreparedPage(built.manifestJson,built.manifestSha256,binding,async i=>built.chunks[i],at,true,limit);
     assert.deepEqual(prepared.entries,dynamic.entries.map(canonical));
     assert.equal(prepared.previous,dynamic.previous);assert.equal(prepared.next,dynamic.next);
    }
   }
  }
  registerScreenplayRoutes(app,c,t,'synthetic-private-cache-secret-at-least-32-characters');
  const store=new PreparedScreenplayStore(owner);
  const worker=async(mode:string,v:unknown,kill=false)=>{
   const child=spawn(process.execPath,['--import','tsx','test/prepared-store-worker.ts',mode],{env:{...process.env,PREPARED_TEST_VERSION:JSON.stringify(v)},stdio:['ignore','pipe','pipe']});
   let out='',err='';child.stdout.on('data',x=>{out+=x;if(kill && out.includes('inserted-uncommitted')) child.kill('SIGKILL');});child.stderr.on('data',x=>err+=x);
   const [code,signal]=await once(child,'close');
   if(kill) assert.equal(signal,'SIGKILL',err);else assert.equal(code,0,err);
   return out.trim();
  };
  const version=()=>withPreparedAuthority(reader,'synthetic-demo',async v=>v);
  const start=await version();
  const childVersion={...start,demoId:'other-demo'};
  assert.equal(await worker('publish',childVersion),'true');
  assert.deepEqual(JSON.parse(await worker('read',childVersion)),{entries:[{type:'chat',text:'child-produced'}]});
  const crashed={...start,demoId:'crashed-demo'};
  await worker('crash',crashed,true);
  assert.equal(await store.readAuthorized(crashed),null,'killed producer cannot expose incomplete row');
  const response=await app.inject('/api/screenplay?demoId=synthetic-demo');
  assert.equal(response.statusCode,200,response.body);
  const page=response.json();
  const coldStart=performance.now();
  assert.equal(await worker('build',start),'true');
  const coldMs=performance.now()-coldStart;
  const warmStart=performance.now();
  const prepared=await withPreparedAuthority(reader,'synthetic-demo',v=>readPrepared(store,v,true));
  const warmMs=performance.now()-warmStart;
  assert.ok(prepared);
  const signer=tokens('synthetic-private-cache-secret-at-least-32-characters');
  const bound=signer.read<any>(prepared.token);
  for(const invalid of ['',signer.sign(null),signer.sign(false),signer.sign([])])
   assert.equal(await readPrepared(store,start,true,invalid),null,'supplied invalid token must never mint a fresh capability');
  for(const invalid of [
   {...bound,kind:'search'}, {...bound,expires:new Date(Date.now()-1000).toISOString()},
   {...bound,expires:'not-a-date'}, {...bound,scope:{...bound.scope,steamId:actor}},
   {...bound,scope:{...bound.scope,day:'2026-01-02'}}, {...bound,filters:{...bound.filters,steamId:actor}},
  ]) assert.equal(await readPrepared(store,start,true,signer.sign(invalid)),null,'invalid binding must not expose cached bytes');
  const normalized=(p:any)=>p.entries.map((e:any)=>{if(e.type!=='voice')return e;const {audio_url,...line}=e.line;return {...e,line};});
  const collect=async(first:any)=>{const all=normalized(first);let next=first.next;
   while(next){const res=await app.inject('/api/screenplay?token='+encodeURIComponent(first.token)+'&cursor='+encodeURIComponent(next)+'&limit=250');assert.equal(res.statusCode,200);const page=res.json();all.push(...normalized(page));next=page.next;}
   return all;};
  const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(digest(normalized(prepared)),digest(await collect(page)),'complete ordered traversal parity');
  const validation=await app.inject('/api/screenplay/validate?token='+encodeURIComponent(prepared.token));
  assert.equal(validation.statusCode,200,validation.body);
  const off=await withPreparedAuthority(reader,'synthetic-demo',v=>readPrepared(store,v,false));
  const dynamicOff=await app.inject('/api/screenplay?demoId=synthetic-demo&showEvents=0');
  assert.equal(digest(normalized(off)),digest(await collect(dynamicOff.json())),'events-off ordered traversal parity');
  const runBrowser=async(privacy=false)=>{
   if(process.env.CACHE_ACCEPTANCE_CHROME!=='1')return;
   const proxy=Fastify({logger:false});
   proxy.all('/api/*',async(req,reply)=>{
    const path=req.raw.url!;const u=new URL(path,'http://localhost');
    let result:any=null;
    if(req.headers['x-cache-proof-mode']==='prepared' && u.pathname==='/api/screenplay' && !u.searchParams.has('cursor') && !u.searchParams.has('clipId')){
     let showEvents=u.searchParams.get('showEvents')!=='0';let allowed=true;
     const signed=u.searchParams.get('token');
     if(signed!==null){
      const checked=await app.inject('/api/screenplay/validate?token='+encodeURIComponent(signed));
      if(checked.statusCode!==200){reply.header('x-proof-cache','dynamic');return reply.code(checked.statusCode).type('application/json').send(checked.body);}
      else {const bound=tokens('synthetic-private-cache-secret-at-least-32-characters').read<any>(signed);showEvents=bound.showEvents!==false;}
     } else allowed=u.searchParams.get('demoId')==='synthetic-demo';
     if(allowed)try {result=await withPreparedAuthority(reader,'synthetic-demo',v=>readPrepared(store,v,showEvents,signed ?? undefined));} catch {result=null;}
    }
    reply.header('cache-control','no-store');
    if(result){reply.header('x-proof-cache','hit');return result;}
    reply.header('x-proof-cache','dynamic');
    const response=await app.inject(path);reply.code(response.statusCode).type('application/json');return reply.send(response.body);
   });
   try {
    if(!privacy){
     const empty=await proxy.inject({url:'/api/screenplay?demoId=synthetic-demo&token=',headers:{'x-cache-proof-mode':'prepared'}});
     assert.notEqual(empty.statusCode,200);
     for(const invalid of [signer.sign(null),signer.sign(false)]){
      const response=await proxy.inject({url:'/api/screenplay?demoId=synthetic-demo&token='+encodeURIComponent(invalid),headers:{'x-cache-proof-mode':'prepared'}});
      assert.notEqual(response.statusCode,200);assert.notEqual(response.headers['x-proof-cache'],'hit');
     }
     for(const invalid of [
      {...bound,kind:'search'}, {...bound,expires:new Date(Date.now()-1000).toISOString()},
      {...bound,scope:{...bound.scope,steamId:actor},filters:{...bound.filters,steamId:actor}},
     ]){
      const response=await proxy.inject({url:'/api/screenplay?token='+encodeURIComponent(signer.sign(invalid)),headers:{'x-cache-proof-mode':'prepared'}});
      assert.equal(response.headers['x-proof-cache'],'dynamic','rejected token must never hit cache');
      if(invalid.kind!=='transcript' || Date.parse(invalid.expires)<=Date.now())assert.notEqual(response.statusCode,200);
     }
    }
    const address=await proxy.listen({host:'127.0.0.1',port:0});
    const child=spawn(process.execPath,['test-durable-cache-browser.mjs'],{cwd:resolve('../web'),env:process.env,stdio:['pipe','pipe','pipe']});
    let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);child.stdin.end(JSON.stringify({api:address,privacy}));
    const [code]=await once(child,'close');assert.equal(code,0,err);console.log(out.trim());
   } finally {await proxy.close();}
  };
  await runBrowser();

  const size=await owner.query('SELECT octet_length(body) AS bytes FROM private_prepared_screenplays WHERE cache_key=$1',[preparedVersionKey(start)]);
  console.log(JSON.stringify({coldBuildMs:Math.round(coldMs),authorizedHitMs:Math.round(warmMs),bytes:size.rows[0].bytes,entries:prepared.entries.length}));
  await assert.rejects(store.publish(start,{token:'secret'}),/Forbidden canonical/);
  // Remove old artifact, then publish the complete old version only after the exclusion commit.
  const oldDocument=await store.readAuthorized(start);assert.ok(oldDocument);
  await owner.query('DELETE FROM private_prepared_screenplays WHERE cache_key=$1',[preparedVersionKey(start)]);
  await owner.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[actor]);
  const changed=await version();
  assert.equal(await store.readAuthorized(changed),null);
  const missStart=performance.now();
  const fresh=await app.inject('/api/screenplay?demoId=synthetic-demo');
  assert.equal(fresh.statusCode,200,fresh.body);
  assert.doesNotMatch(fresh.body,/VOICE CANARY|CHAT CANARY|ACTOR CANARY/);
  const freshEntries=await collect(fresh.json());
  const missFallbackMs=performance.now()-missStart;
  // A late producer may publish the old generation but cannot replace the new key.
  assert.equal(await store.publish(start,oldDocument),true);
  assert.equal(await store.readAuthorized(changed),null);
  const authHit=await withPreparedAuthority(reader,'synthetic-demo',v=>readPrepared(store,v,true));
  assert.equal(authHit,null,'late old publication cannot satisfy fresh authority');
  await runBrowser(true);
  const rebuildStart=performance.now();
  assert.equal(await prepareDemo(app,store,changed,version),true);
  const rebuildMs=performance.now()-rebuildStart;
  const excludedHitStart=performance.now();
  const excludedHit=await withPreparedAuthority(reader,'synthetic-demo',v=>readPrepared(store,v,true));
  const excludedHitMs=performance.now()-excludedHitStart;
  assert.equal(digest(normalized(excludedHit)),digest(freshEntries));
  const retained=await owner.query('SELECT count(*)::int AS versions,sum(octet_length(body))::int AS bytes,pg_total_relation_size(\'private_prepared_screenplays\')::text AS disk_bytes FROM private_prepared_screenplays');
  console.log(JSON.stringify({missFallbackMs:Math.round(missFallbackMs),excludedRebuildMs:Math.round(rebuildMs),excludedHitMs:Math.round(excludedHitMs),excludedEntries:freshEntries.length,...retained.rows[0]}));
  await runBrowser(true);
  await owner.query('DELETE FROM catalog.excluded_speakers');
  const beforeRevoke=await version();
  await owner.query('REVOKE SELECT ON serve.player_chat FROM cache_acceptance_reader');
  const afterRevoke=await version();
  assert.equal(afterRevoke.epoch,beforeRevoke.epoch);
  assert.notEqual(afterRevoke.contentAuthority,beforeRevoke.contentAuthority);
  assert.equal(await store.readAuthorized(afterRevoke),null);
  await owner.query('GRANT SELECT ON serve.player_chat TO cache_acceptance_reader');
  const beforeWithdrawal=await version();
  await owner.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('voice-canary')");
  const withdrawn=await version();
  assert.notEqual(withdrawn.epoch,beforeWithdrawal.epoch);
  assert.equal(await store.readAuthorized(withdrawn),null);
  const withdrawnPage=await app.inject('/api/screenplay?demoId=synthetic-demo');
  assert.equal(withdrawnPage.statusCode,200);assert.equal(withdrawnPage.json().entries.length,0);
  await owner.query("DELETE FROM catalog.withdrawals WHERE clip_id='voice-canary'");
  await owner.query(`CREATE TABLE catalog.test_policy_lease(expires_at timestamptz NOT NULL);
    INSERT INTO catalog.test_policy_lease VALUES(now()+interval '1 minute');
    CREATE OR REPLACE VIEW serve.policy AS SELECT epoch FROM catalog.privacy_policy WHERE singleton
      AND EXISTS (SELECT 1 FROM catalog.test_policy_lease WHERE expires_at>clock_timestamp())`);
  assert.ok(await version());
  await owner.query("UPDATE catalog.test_policy_lease SET expires_at=now()-interval '1 second'");
  await assert.rejects(version(),'expired lease must fail closed');
  const expiredLeaseResponse=await app.inject('/api/screenplay?token='+encodeURIComponent(prepared.token));
  assert.notEqual(expiredLeaseResponse.statusCode,200);assert.doesNotMatch(expiredLeaseResponse.body,/VOICE CANARY|CHAT CANARY/);
  await owner.query("UPDATE catalog.test_policy_lease SET expires_at=now()+interval '1 minute'");
  await owner.query('UPDATE catalog.snapshots SET expires_at=now()-interval \'1 second\'');
  await assert.rejects(version());
  await owner.query('DELETE FROM private_prepared_screenplays');
  assert.equal((await owner.query('SELECT count(*)::int AS count FROM private_prepared_screenplays')).rows[0].count,0);
  const limited=new PreparedScreenplayStore(owner,{artifactBytes:1024,storeBytes:1024,artifacts:1});
  const quotaVersion={...start,demoId:'quota'};
  assert.equal(await limited.publish(quotaVersion,{value:'live'}),true);
  await owner.query("INSERT INTO private_prepared_screenplays VALUES('expired',now()-interval '1 second',$1,'x')",[Buffer.from('expired')]);
  assert.equal(await limited.publish({...start,demoId:'quota-other'},{value:'new'}),false);
  assert.equal((await owner.query("SELECT count(*)::int n FROM private_prepared_screenplays WHERE cache_key='expired'")).rows[0].n,0,'rejected fill commits reclamation');
  await owner.query("INSERT INTO private_prepared_screenplays VALUES('expired',now()-interval '1 second',$1,'x')",[Buffer.from('expired')]);
  assert.equal(await limited.publish(quotaVersion,{value:'live'}),false);
  assert.equal((await owner.query("SELECT count(*)::int n FROM private_prepared_screenplays WHERE cache_key='expired'")).rows[0].n,0,'duplicate fill commits reclamation');
  await owner.query("UPDATE private_prepared_screenplays SET expires_at=now()-interval '1 second'");
  assert.equal(await limited.pruneExpired(),1,'explicit idle maintenance reclaims expired rows');
  assert.equal((await owner.query('SELECT count(*)::int AS count FROM private_prepared_screenplays')).rows[0].count,0);
 } finally {await app.close();await reader.end();await owner.end();}
});
