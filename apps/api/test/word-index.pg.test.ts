import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import pg from 'pg';
import {PgCatalog,predicate} from '../src/catalog.js';
import {writeFileSync,openSync,closeSync,unlinkSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {indexTranscript,installWordIndex,stageWordIndex,cleanupWordIndex,generateWordIndex,validateWordIndex,wordContentDigest,type WordIndexPayload} from '../src/word-index-publish.js';
import {publishedWordCloud,publishedWordOccurrences} from '../src/word-index.js';
import {ensureSharedRoles} from './shared-roles.js';
const steam='76561197960265729',demo='a'.repeat(64),dump='d'.repeat(64);
const sha=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const texts=["Go go! CAN’T can't ς Σ",'Rare go','Unknown date go'];
const keys=texts.map((_,i)=>({session:'2026-01-01',demo,time:i,ordinal:i,type:'voice',id:'clip'+i}));
const unknowns=['Ｔｈｅ quick brown fox','the quick-fox',...Array.from({length:605},(_,i)=>'the unidentified '+i)];
const searchRows=()=>[...texts.map((text,i)=>['clip'+i,'100',sha(text)] as [string,string,string]),...unknowns.map((text,i)=>['unknown'+i,'101',sha(text)] as [string,string,string])];
const payload=():WordIndexPayload=>({format:'tf2-word-index-v3',snapshot_id:'17',dump_sha256:dump,policy_inputs:{excluded:[],blocked:[],bindings:[],snapshot:['17',null]},demos:[demo],recordings:texts.length,content_sha256:wordContentDigest(texts.map((text,i)=>['clip'+i,steam,sha(text)])),search_recordings:searchRows().length,search_content_sha256:wordContentDigest(searchRows())});
test('word index uses exact normalized occurrence positions and UTF16 tie ordering',()=>{
 const p=payload();validateWordIndex(p);
 assert.deepEqual(indexTranscript(texts[0]).map(([w,,positions])=>[w,positions]),[["can't",[2,3]],['go',[0,1]],['σ',[4,5]]]);
 const forged=payload();forged.recordings=-1;assert.throws(()=>validateWordIndex(forged));
});
const url=process.env.PROFILE_TEST_DATABASE_URL;
test('indexed cloud and postings preserve scoped counts, sealed transcript proof and withdrawal',{skip:!url},async()=>{
 const root=new pg.Pool({connectionString:url});const name='word_'+randomBytes(5).toString('hex');
 await ensureSharedRoles(root,'tf2_api','tf2_db_owner');
 await root.query('CREATE DATABASE '+name);const target=new URL(url!);target.pathname='/'+name;
 const admin=new pg.Pool({connectionString:target.toString()});let reader:pg.Pool|undefined;
 try{
  await admin.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${name} FROM PUBLIC,tf2_api;
   GRANT CREATE,TEMPORARY ON DATABASE ${name} TO tf2_db_owner;CREATE SCHEMA serve AUTHORIZATION tf2_db_owner;
   CREATE TABLE public.live(active boolean,publication_id text);INSERT INTO public.live VALUES(true,'parent');
   CREATE TABLE public.excluded(steam_id text PRIMARY KEY);
   CREATE VIEW serve.screenplay_current_authority AS SELECT '${dump}'::text dump_sha256,encode(sha256(convert_to(jsonb_build_array('screenplay-authority-v2','${dump}'::text,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,jsonb_build_array('17'::text,NULL))::text,'UTF8')),'hex') authority_sha256 FROM public.live WHERE active AND NOT EXISTS(SELECT FROM public.excluded);
   CREATE VIEW serve.screenplay_publications WITH(security_barrier=true) AS SELECT live.publication_id,17::bigint snapshot_id,'{"kind":"snapshot"}'::jsonb build_scope FROM public.live JOIN serve.screenplay_current_authority ON live.active;
   CREATE VIEW serve.screenplay_demos AS SELECT publication_id,0 variant,1 AS demo_key,'${demo}'::text demo_id FROM serve.screenplay_publications;
   CREATE VIEW serve.policy AS SELECT 7::bigint epoch;CREATE VIEW serve.snapshots AS SELECT 17::bigint snapshot_id FROM public.live WHERE active;
   CREATE TABLE public.entries(publication_id text,variant int,entry_no bigint,demo_id text,entry_id text,entry_type text,recorded_at timestamptz,session_order text,time_ms bigint,ordinal bigint,payload jsonb);
   CREATE VIEW serve.screenplay_entries WITH(security_barrier=true) AS SELECT e.*,1 AS demo_key FROM public.entries e JOIN serve.screenplay_publications p USING(publication_id);
   CREATE VIEW serve.clips AS SELECT 17::bigint snapshot_id,e.demo_id,e.entry_id AS clip_id,e.payload->'line'->>'steam_id' AS steam_id,e.payload->'line'->>'transcript' AS transcript, CASE WHEN e.payload->'line'->>'steam_id' IS NULL THEN 101 ELSE 100 END::bigint AS audio_bytes FROM public.entries e WHERE current_user='tf2_api' AND NOT EXISTS(SELECT FROM public.excluded x WHERE x.steam_id=e.payload->'line'->>'steam_id');
   CREATE VIEW serve.player_chat AS SELECT 17::bigint snapshot_id,''::text demo_id WHERE false;CREATE VIEW serve.gameplay_events AS SELECT * FROM serve.player_chat;CREATE VIEW serve.player_events AS SELECT * FROM serve.player_chat;
   GRANT USAGE ON SCHEMA serve TO tf2_api;GRANT SELECT ON ALL TABLES IN SCHEMA serve TO tf2_api,tf2_db_owner;`);
  for(const [i,text] of texts.entries())await admin.query('INSERT INTO public.entries VALUES($1,0,$2,$3,$4,$5,$6,$7,$8,$8,$9)', ['parent',i+1,demo,'clip'+i,'voice',i===2?null:'2026-01-01T01:00:00Z','2026-01-01',i,JSON.stringify({key:keys[i],line:{steam_id:steam,transcript:text}})]);
  for(const [i,text] of unknowns.entries())await admin.query('INSERT INTO public.entries(publication_id,variant,entry_no,demo_id,entry_id,entry_type,payload) VALUES($1,0,$2,$3,$4,$5,$6)', ['parent',i+4,demo,'unknown'+i,'voice',JSON.stringify({line:{steam_id:null,transcript:text}})]);
  reader=new pg.Pool({connectionString:target.toString(),options:'-c role=tf2_api -c default_transaction_read_only=on -c statement_timeout=5000'});
  assert.equal((await reader.query("SELECT has_database_privilege(current_user,current_database(),'TEMP') AS temp")).rows[0].temp,false);
  assert.equal((await reader.query('SHOW default_transaction_read_only')).rows[0].default_transaction_read_only,'on');
  const install=async(p:WordIndexPayload)=>{const body=Buffer.from(JSON.stringify(p));await stageWordIndex(admin,body,sha(body));return installWordIndex(admin,body,sha(body))};
  const holder=await admin.connect(),sourcePool=new pg.Pool({connectionString:target.toString(),max:1});
  try{
   await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const exported=(await holder.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
   const source={connect:async()=>{const client=await sourcePool.connect();await client.query('SET SESSION AUTHORIZATION tf2_api');return client}} as pg.Pool;
   const generated=await generateWordIndex(source,{snapshot_id:'17',policy_epoch:'7',candidates:[demo],policy_inputs:payload().policy_inputs},exported,dump);
   assert.deepEqual(generated,payload(),'source generation emits immutable bound bytes with the same tokenizer');
  }finally{await holder.query('ROLLBACK');holder.release();await sourcePool.end()}
  let receipt;
  if(process.env.WORD_INDEX_CLI_TEST==='1'){
   const body=Buffer.from(JSON.stringify(payload())),digest=sha(body),file='.word-index-cli-'+name+'.json';writeFileSync(file,body,{mode:0o600});
   try{
    for(const command of ['stage','install','cleanup']){
     const fd=openSync(file,'r'),start=performance.now();
     const runAs=process.env.WORD_INDEX_RUNUSER_TEST==='1'?['/usr/sbin/runuser','-u','postgres','-g','tf2_api','--']:[];
     const child=spawnSync('/bin/bash',['-c','ulimit -c 0; ulimit -v 524288; export MALLOC_ARENA_MAX=1; exec "$@"','word-index-limit',...runAs,process.execPath,'--jitless','--max-old-space-size=128','dist/word-index-publish-cli.js',command,'--database',name,'--input','/dev/stdin','--sha256',digest],{stdio:[fd,'pipe','pipe'],encoding:'utf8'});closeSync(fd);
     assert.equal(child.status,0,child.stderr);const ack=JSON.parse(child.stdout);assert.equal(ack.ok,true);assert.equal(ack.word_index_sha256,digest);
     console.log(JSON.stringify({cli:command,elapsed_ms:Math.round(performance.now()-start),limit_as_kib:524288,stdin:'regular_file',ok:true}));
     if(command==='stage')assert.equal((await admin.query('SELECT FROM serve.word_indexes')).rowCount,0,'CLI stage remains unselected');
     if(command==='install')receipt=ack;
    }
   }finally{unlinkSync(file)}
  }else receipt=await install(payload());
  assert.equal(receipt.recordings,3);assert.ok(receipt.postings>0);
  assert.equal((await reader.query("SELECT has_database_privilege(current_user,current_database(),'TEMP') AS temp")).rows[0].temp,false,'staging leaves API TEMP denied');
  await assert.rejects(reader.query(`INSERT INTO origin_private.search_recordings VALUES(1,'forbidden',0,''::tsvector)`),/read-only|permission denied/);
  const catalog=new PgCatalog(reader);
  const planBefore=(await reader.query('SHOW enable_nestloop')).rows[0].enable_nestloop;
  const jitBefore=(await reader.query('SHOW jit')).rows[0].jit;
  for(const query of ['the','"quick brown"','quick-fox','go OR rare','-the','Ｔｈｅ','absentzzzz']){
   const p=predicate('17',{q:query});
   const expected: pg.QueryResultRow[]=(await reader.query(`SELECT * FROM serve.clips WHERE ${p.text} ORDER BY clip_id LIMIT 101`,p.values)).rows;
   const totals: {count:number;bytes:number}=(await reader.query(`SELECT count(*)::integer count,coalesce(sum(audio_bytes),0)::float8 bytes FROM serve.clips WHERE ${p.text}`,p.values)).rows[0];
   assert.deepEqual(await catalog.textPage('17',query,'',101),{rows:expected,...totals},'native semantics and complete ordered DTO: '+query);
   assert.deepEqual(await catalog.textPage('17',query,'zzzz',101),{rows:[],...totals},'an empty later page keeps the totals: '+query);
   // Small and later pages: the same rows, order and whole-search totals.
   const all: pg.QueryResultRow[]=(await reader.query(`SELECT * FROM serve.clips WHERE ${p.text} ORDER BY clip_id`,p.values)).rows;
   for(const limit of [2,31,101])for(const at of [undefined,0,Math.floor(all.length/2),all.length-1]){
    if(at!==undefined&&!all[at])continue;
    const after=at===undefined?'':all[at].clip_id,rows=all.slice(at===undefined?0:at+1).slice(0,limit);
    assert.deepEqual(await catalog.textPage('17',query,after,limit),{rows,...totals},`${query} limit ${limit} after ${at}`);
    assert.deepEqual(await catalog.search('17',{q:query},after,limit),rows,`fallback ${query} limit ${limit} after ${at}`);
   }
  }
  assert.equal((await reader.query('SHOW enable_nestloop')).rows[0].enable_nestloop,planBefore);
  assert.equal((await reader.query('SHOW jit')).rows[0].jit,jitBefore);
  assert.equal((await reader.query('SELECT count(*)::integer n FROM serve.search_recordings')).rows[0].n,searchRows().length);
  await admin.query('INSERT INTO public.excluded VALUES($1)',[steam]);
  assert.equal((await reader.query('SELECT FROM serve.search_recordings')).rowCount,0,'tightening policy hides the whole old generation');
  assert.equal(await catalog.textPage('17','the','',101),undefined,'a hidden index is reported, never read as no matches');
  await admin.query('DELETE FROM public.excluded');
  assert.equal((await catalog.textPage('17','the','',101))?.count,unknowns.length,'loosening restores current generation');
  await admin.query('REVOKE SELECT ON serve.search_recordings FROM tf2_api');
  await assert.rejects(catalog.textPage('17','the','',101),/permission denied/);
  await admin.query('GRANT SELECT ON serve.search_recordings TO tf2_api');
  const forgedSearch=payload();forgedSearch.search_content_sha256='f'.repeat(64);
  await assert.rejects(install(forgedSearch),/Search content mismatch/);
  const wrongSearch=payload();wrongSearch.search_recordings++;
  await assert.rejects(install(wrongSearch),/Search recording count mismatch/);
  const cloud=await publishedWordCloud(reader,'17',{steamId:steam});
  assert.equal(cloud.totalTokens,11);assert.equal(cloud.distinctTokens,6);assert.deepEqual(cloud.words[0],{token:'go',count:4});
  const day=await publishedWordCloud(reader,'17',{steamId:steam,day:'2026-01-01'});assert.equal(day.totalTokens,8);
  assert.deepEqual((await publishedWordCloud(reader,'17',{steamId:steam,demoId:demo})).words,cloud.words);
  assert.deepEqual((await publishedWordCloud(reader,'17',{steamId:steam,day:'2025-01-01'})).words,[]);
  const first=await publishedWordOccurrences(reader,'17',{steamId:steam},'go',undefined,0,1);assert.deepEqual(first.matches.map(m=>[m.clip_id,m.token_index]),[['clip0',0],['clip0',1]]);
  const second=await publishedWordOccurrences(reader,'17',{steamId:steam},'go',first.matches[1].key,first.matches[1].token_index,1);assert.deepEqual(second.matches.map(m=>[m.clip_id,m.token_index]),[['clip0',1],['clip1',1]]);
  const rare=await publishedWordOccurrences(reader,'17',{steamId:steam},'rare',undefined,0,100);assert.deepEqual(rare.matches.map(m=>m.clip_id),['clip1']);
  const bad=payload();bad.content_sha256='f'.repeat(64);await assert.rejects(install(bad),/sealed transcript mismatch/);
  const wrong=payload();wrong.recordings++;await assert.rejects(install(wrong),/sealed recording count mismatch/);
  await install(payload());await cloud.assertCurrent();
  const blocker=await admin.connect();
  try{
   await blocker.query("SELECT pg_advisory_lock(hashtext('tf2-word-index-stage'))");const body=Buffer.from(JSON.stringify(payload()));
   await assert.rejects(installWordIndex(admin,body,sha(body)),/stage is busy/);
  }finally{await blocker.query("SELECT pg_advisory_unlock(hashtext('tf2-word-index-stage'))");blocker.release()}
  const incomplete=Buffer.from(JSON.stringify(payload())+'  ');await assert.rejects(installWordIndex(admin,incomplete,sha(incomplete)),/completed build unavailable/);
  const freshBody=Buffer.from(JSON.stringify(payload())+'\n'),freshSha=sha(freshBody);
  await stageWordIndex(admin,freshBody,freshSha);await cloud.assertCurrent();
  assert.equal((await admin.query('SELECT index_id FROM serve.word_indexes')).rows[0].index_id,sha(Buffer.from(JSON.stringify(payload()))),'unselected staging is invisible');
  await installWordIndex(admin,freshBody,freshSha);await assert.rejects(cloud.assertCurrent(),/expired/);
  // An interrupted stage can have committed postings but no completion counts.
  const abandoned=await admin.query(`INSERT INTO origin_private.word_index_builds
    (index_id,publication_id,recordings,content_sha256) VALUES($1,'parent',3,$2) RETURNING generation_key`,['0'.repeat(64),payload().content_sha256]);
  const orphan=abandoned.rows[0].generation_key;
  await admin.query(`INSERT INTO origin_private.word_postings VALUES($1,$2,'orphan',9,1,'',ARRAY[0],'006f')`,[orphan,steam]);
  const newerBody=Buffer.from(JSON.stringify(payload())+'\n\n'),newerSha=sha(newerBody);
  await stageWordIndex(admin,newerBody,newerSha);
  assert.equal((await admin.query('SELECT FROM origin_private.word_index_builds WHERE generation_key=$1',[orphan])).rowCount,0);
  assert.equal((await admin.query('SELECT FROM origin_private.word_postings WHERE generation_key=$1',[orphan])).rowCount,0);
  await cleanupWordIndex(admin,freshBody,freshSha);
  assert.equal((await admin.query('SELECT FROM origin_private.word_index_builds WHERE index_id=$1',[newerSha])).rowCount,1,'A cleanup preserves newer staged B');
  await installWordIndex(admin,newerBody,newerSha);await cleanupWordIndex(admin,newerBody,newerSha);
  // A completed candidate can also be stranded before its selector transaction.
  // The same authenticated bytes bind to a distinct native parent on the new capture.
  const pending=Buffer.from(JSON.stringify(payload())+'  '),pendingSha=sha(pending);
  await stageWordIndex(admin,pending,pendingSha);
  const superseded=(await admin.query('SELECT generation_key FROM origin_private.word_index_builds WHERE index_id=$1',[pendingSha])).rows[0].generation_key;
  await admin.query("BEGIN;UPDATE public.live SET publication_id='next-parent';UPDATE public.entries SET publication_id='next-parent';COMMIT");
  await assert.rejects(publishedWordCloud(reader,'17',{steamId:steam}),/not ready/);
  const current=await stageWordIndex(admin,pending,pendingSha);
  assert.equal(current.publication_id,'next-parent');
  for(const table of ['word_index_builds','word_postings','word_frequencies','word_scopes','search_recordings'])
   assert.equal((await admin.query('SELECT FROM origin_private.'+table+' WHERE generation_key=$1 LIMIT 1',[superseded])).rowCount,0);
  await assert.rejects(publishedWordCloud(reader,'17',{steamId:steam}),/not ready/);
  await installWordIndex(admin,pending,pendingSha);await cleanupWordIndex(admin,pending,pendingSha);
  const selected=await publishedWordCloud(reader,'17',{steamId:steam});await selected.assertCurrent();
  await admin.query('REVOKE SELECT ON serve.word_frequencies FROM tf2_api');await assert.rejects(selected.assertCurrent(),/expired/);await admin.query('GRANT SELECT ON serve.word_frequencies TO tf2_api');
  assert.equal((await admin.query("SELECT has_table_privilege('tf2_api','origin_private.word_postings','SELECT') AS raw")).rows[0].raw,false);
  assert.equal((await admin.query("SELECT has_table_privilege('tf2_api','origin_private.search_recordings','SELECT') AS raw")).rows[0].raw,false);
  await admin.query('UPDATE public.live SET active=false');assert.equal(await catalog.textPage('17','the','',101),undefined);await assert.rejects(selected.assertCurrent(),/expired/);await assert.rejects(publishedWordCloud(reader,'17',{steamId:steam}),/not ready/);
 }finally{await reader?.end();await admin.end();await root.query('DROP DATABASE '+name+'');await root.end()}
});

test('bound word receipt is generated on a source database without receiver publications',{skip:!url},async()=>{
 const root=new pg.Pool({connectionString:url}),name='word_source_'+randomBytes(5).toString('hex');
 await ensureSharedRoles(root,'tf2_api');
 await root.query('CREATE DATABASE '+name);const target=new URL(url!);target.pathname='/'+name;
 const admin=new pg.Pool({connectionString:target.toString()}),sourcePool=new pg.Pool({connectionString:target.toString(),max:1});
 let holder:pg.PoolClient|undefined;
 try{
  const eventDemo='b'.repeat(64),emptyDemo='c'.repeat(64);
  await admin.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${name} FROM PUBLIC,tf2_api;
   CREATE SCHEMA serve;CREATE TABLE public.source_policy(epoch bigint);INSERT INTO public.source_policy VALUES(7);
   CREATE VIEW serve.policy AS SELECT epoch FROM public.source_policy;
   CREATE VIEW serve.snapshots AS SELECT 17::bigint snapshot_id;
   CREATE TABLE public.source_clips(clip_id text,steam_id text,transcript text,audio_bytes bigint);
   CREATE VIEW serve.clips AS SELECT 17::bigint snapshot_id,'${demo}'::text demo_id,c.* FROM public.source_clips c WHERE current_user='tf2_api';
   CREATE VIEW serve.player_events AS SELECT 17::bigint snapshot_id,'${eventDemo}'::text demo_id;
   CREATE VIEW serve.player_chat AS SELECT * FROM serve.player_events WHERE false;
   CREATE VIEW serve.gameplay_events AS SELECT * FROM serve.player_chat;
   GRANT USAGE ON SCHEMA serve TO tf2_api;GRANT SELECT ON ALL TABLES IN SCHEMA serve TO tf2_api;`);
  await admin.query('INSERT INTO public.source_clips VALUES($1,$2,$3,123),($4,NULL,$5,456)',['known',steam,'the known','unknown','the unknown']);
  assert.equal((await admin.query("SELECT to_regclass('serve.screenplay_current_authority') AS authority,to_regclass('serve.screenplay_publications') AS publication")).rows[0].authority,null);
  holder=await admin.connect();await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const exported=(await holder.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
  // Mutations after export cannot change the capture-bound receipt.
  await admin.query("UPDATE public.source_policy SET epoch=8;UPDATE public.source_clips SET transcript='later source'");
  const source={connect:async()=>{const client=await sourcePool.connect();await client.query('SET SESSION AUTHORIZATION tf2_api');return client}} as pg.Pool;
  const inventory={snapshot_id:'17',policy_epoch:'7',candidates:[demo,eventDemo,emptyDemo],policy_inputs:payload().policy_inputs};
  const generated=await generateWordIndex(source,inventory,exported,dump);
  assert.deepEqual(generated,{format:'tf2-word-index-v3',snapshot_id:'17',dump_sha256:dump,policy_inputs:inventory.policy_inputs,
   demos:[demo,eventDemo],recordings:1,content_sha256:wordContentDigest([['known',steam,sha('the known')]]),
   search_recordings:2,search_content_sha256:wordContentDigest([['known','123',sha('the known')],['unknown','456',sha('the unknown')]])});
  assert.equal((await generateWordIndex(source,inventory,exported)).dump_sha256,null,'capture can attach its finished dump hash later');
  await assert.rejects(generateWordIndex(source,{...inventory,policy_epoch:'8'},exported,dump),/Source policy changed/);
  await assert.rejects(generateWordIndex(source,{...inventory,snapshot_id:'18',policy_inputs:{...inventory.policy_inputs,snapshot:['18',null]}},exported,dump),/Source snapshot unavailable/);
  await assert.rejects(generateWordIndex(source,inventory,exported,'not-a-dump-hash'));
 }finally{
  if(holder){await holder.query('ROLLBACK');holder.release()}
  await sourcePool.end();await admin.end();await root.query('DROP DATABASE '+name+'');await root.end();
 }
});
