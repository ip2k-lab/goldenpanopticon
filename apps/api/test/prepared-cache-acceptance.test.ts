/** Synthetic disposable PostgreSQL acceptance experiment, not a serving implementation. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {get} from 'node:http';
import pg from 'pg';
import Fastify from 'fastify';
import {PgScreenplayCatalog} from '../src/screenplay-catalog.js';
import {PgTranscriptCatalog} from '../src/transcript-catalog.js';
import {registerScreenplayRoutes} from '../src/screenplay.js';
const url=process.env.CACHE_ACCEPTANCE_DATABASE_URL;
const actor='76561198000000000', target='76561198000000001', assist='76561198000000002';
test('disposable prepared candidate rejects real policy and grant changes', {skip:!url,timeout:120000},async()=>{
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
   CREATE ROLE cache_acceptance_reader LOGIN PASSWORD 'synthetic-reader-only' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
   GRANT USAGE ON SCHEMA serve TO cache_acceptance_reader;
   GRANT SELECT ON ALL TABLES IN SCHEMA serve TO cache_acceptance_reader;
  `);
  const c=new PgScreenplayCatalog(reader), t=new PgTranscriptCatalog(reader);
  registerScreenplayRoutes(app,c,t,'synthetic-private-cache-secret-at-least-32-characters');
  const fetchPage=async(showEvents=true)=>{const r=await app.inject(`/api/screenplay?demoId=synthetic-demo&showEvents=${showEvents?'1':'0'}`);assert.equal(r.statusCode,200,r.body);return r.json();};
  const fingerprint=async()=>JSON.stringify({epoch:await t.policy(),snapshot:(await t.snapshot('1'))?.snapshot_id,authority:await c.contentAuthority()});
  const prepare=async()=>{const start=await fingerprint(),page=await fetchPage();assert.equal(await fingerprint(),start);return {start,page};};
  const normalize=(page:any)=>page.entries.map((e:any)=>{if(e.type!=='voice')return e;const {audio_url,...line}=e.line;return {...e,line};});
  const cached=await prepare();
  assert.deepEqual(normalize(cached.page),normalize(await fetchPage()),'cached and dynamic ordered entries match');
  const off=await fetchPage(false);
  assert.deepEqual(normalize(cached.page).filter((e:any)=>e.type!=='event'),normalize(off),'events-off retains chat and voice');
  const runBrowser=async(privacy?:any)=>{
   if(process.env.CACHE_ACCEPTANCE_CHROME!=='1')return;
   const prepared=(page:any)=>({...page,entries:normalize(page).map((e:any)=>e.type==='voice'?{...e,line:{...e.line,audio_url:`/api/clips/${encodeURIComponent(e.line.clip_id)}/audio?token=${encodeURIComponent(page.token)}`}}:e)});
   const child=spawn(process.execPath,['test-prepared-cache-browser.mjs'],{cwd:resolve('../web'),env:process.env,stdio:['pipe','pipe','pipe']});
   let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
   child.stdin.end(JSON.stringify({on:{dynamic:cached.page,prepared:prepared(cached.page)},off:{dynamic:off,prepared:prepared(off)},privacy}));
   const [code]=await once(child,'close');assert.equal(code,0,err);console.log(out.trim());
  };
  await runBrowser();
  assert.match(JSON.stringify(cached.page),/VOICE CANARY/);assert.match(JSON.stringify(cached.page),/CHAT CANARY/);assert.match(JSON.stringify(cached.page),/ACTOR CANARY/);
  const read=async(artifact:typeof cached,hook?:()=>Promise<void>)=>{const first=await fingerprint();await hook?.();const last=await fingerprint();return first===artifact.start&&last===artifact.start?{kind:'cache',page:artifact.page}:{kind:'fallback',page:await fetchPage()};};
  for(const who of [actor,target,assist]){
   const current=await prepare();
   const result=await read(current,()=>owner.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[who]).then(()=>{}));
   assert.equal(result.kind,'fallback');const body=JSON.stringify(result.page);
   assert.ok(!body.includes(who),'excluded identity must not appear');
   assert.ok(!body.includes('combat-canary'),'combat row with excluded actor, target or assist must disappear');
   if(who===actor){assert.ok(!body.includes('VOICE CANARY'));assert.ok(!body.includes('CHAT CANARY'));await runBrowser(result.page);}
   await owner.query('DELETE FROM catalog.excluded_speakers');
  }
  const beforeGrant=await prepare();const epoch=await t.policy();
  const revoked=await read(beforeGrant,()=>owner.query('REVOKE SELECT ON serve.player_chat FROM cache_acceptance_reader').then(()=>{}));
  assert.equal(await t.policy(),epoch,'optional grants are independent of policy epoch');
  assert.equal(revoked.kind,'fallback');assert.ok(!JSON.stringify(revoked.page).includes('CHAT CANARY'));
  await owner.query('GRANT SELECT ON serve.player_chat TO cache_acceptance_reader');
  const beforeGameplay=await prepare();
  const noGameplay=await read(beforeGameplay,()=>owner.query('REVOKE SELECT ON serve.gameplay_events FROM cache_acceptance_reader').then(()=>{}));
  assert.equal(noGameplay.kind,'fallback');assert.ok(!JSON.stringify(noGameplay.page).includes('combat-canary'));
  await owner.query('GRANT SELECT ON serve.gameplay_events TO cache_acceptance_reader');
  // Model the final authority read as the request's authorization point.
  // A commit afterwards does not retract already authorized bytes. Record
  // ordering and require the next request and stale promotion to fail closed.
  const beforeBoundary=await prepare();const order:string[]=[];
  const probe=Fastify({logger:false});let candidate=beforeBoundary;
  probe.get('/prepared',async(_req,reply)=>{
    const version=await fingerprint();order.push('last-authority-read');
    const value=version===candidate.start?{kind:'cache',page:candidate.page}:{kind:'fallback',page:await fetchPage()};
    if(order.length===1){await owner.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[actor]);order.push('writer-commit');}
    reply.header('cache-control','no-store');return value;
  });
  const address=await probe.listen({host:'127.0.0.1',port:0});
  const inflight=await new Promise<string>((resolve,reject)=>get(address+'/prepared',response=>{
   order.push('response-headers-received');let body='';let first=true;
   response.on('data',chunk=>{if(first){order.push('first-bytes-received');first=false;}body+=chunk;});
   response.on('end',()=>resolve(body));response.on('error',reject);
  }).on('error',reject));
  assert.deepEqual(order,['last-authority-read','writer-commit','response-headers-received','first-bytes-received']);
  assert.match(inflight,/VOICE CANARY/,'authorized-before-commit response may complete');
  const fresh=await probe.inject('/prepared');assert.equal(fresh.headers['cache-control'],'no-store');
  assert.equal(fresh.json().kind,'fallback');assert.ok(!fresh.body.includes('VOICE CANARY'));
  // Build captured before commit must not replace the current generation.
  const pending=beforeBoundary;const generation=await fingerprint();
  const promoted=pending.start===generation;if(promoted)candidate=pending;
  assert.equal(promoted,false,'old generation cannot be promoted after commit');
  const afterPromotion=await probe.inject('/prepared');assert.equal(afterPromotion.json().kind,'fallback');
  assert.ok(!afterPromotion.body.includes('VOICE CANARY'));await probe.close();
  await owner.query('DELETE FROM catalog.excluded_speakers');
  // Version-addressed publication: an old producer may complete after a
  // commit, but its bytes remain reachable only through its old fingerprint.
  const builtBeforeCommit=await prepare();const versions=new Map<string,typeof cached>();
  const compared=await fingerprint();assert.equal(compared,builtBeforeCommit.start);
  await owner.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[actor]);
  versions.set(compared,builtBeforeCommit); // deliberately late publication
  const versioned=Fastify({logger:false});
  versioned.get('/prepared',async(_req,reply)=>{
    const authoritative=await fingerprint();const exact=versions.get(authoritative);
    reply.header('cache-control','no-store');
    return exact?{kind:'cache',page:exact.page}:{kind:'fallback',page:await fetchPage()};
  });
  const missed=await versioned.inject('/prepared');assert.equal(missed.headers['cache-control'],'no-store');
  assert.equal(missed.json().kind,'fallback');assert.ok(!missed.body.includes('VOICE CANARY'));
  const rebuilt=await prepare();versions.set(rebuilt.start,rebuilt);
  const hit=await versioned.inject('/prepared');assert.equal(hit.headers['cache-control'],'no-store');
  assert.equal(hit.json().kind,'cache');assert.ok(!hit.body.includes('VOICE CANARY'));
  assert.ok(!hit.body.includes('CHAT CANARY'));assert.ok(!hit.body.includes('combat-canary'));
  await versioned.close();await owner.query('DELETE FROM catalog.excluded_speakers');
  const beforeWithdrawal=await prepare();
  const withdrawn=await read(beforeWithdrawal,()=>owner.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('voice-canary')").then(()=>{}));
  assert.equal(withdrawn.kind,'fallback');assert.equal(withdrawn.page.entries.length,0,'withdrawal removes the complete demo');
  console.log('Actual PostgreSQL exclusions, revokes, withdrawal, post-commit reads and stale promotion passed; in-flight authorization order recorded.');
 } finally {await app.close();await reader.end();await owner.end();}
});
