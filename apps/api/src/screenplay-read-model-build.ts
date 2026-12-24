import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {ProjectionTimings,type WriteTiming} from './screenplay-build-timings.js';
import type {Pool,PoolClient} from 'pg';
import {PgScreenplayCatalog,type Entry} from './screenplay-catalog.js';
import {modelKeys,modelDigest,type ModelInput,type ModelRow} from './screenplay-read-model.js';
import {credits} from './screenplay-credits.js';
import {averagePlayers} from './screenplay-occupancy.js';
import {ActorRanker} from './screenplay-read-model-actors.js';
import {unsignedEntry} from './screenplay-read-model-payload.js';
import {projectionManifest} from './screenplay-read-model-manifest.js';
import {NATIVE_HYDRATION_SQL} from './screenplay-native-hydration.js';
import {MAP_CONTEXT_HYDRATION_SQL,GAMEPLAY_HYDRATION_SQL,GAMEPLAY_WEAPON_HYDRATION_SQL,GAMEPLAY_KILL_HYDRATION_SQL} from './screenplay-gameplay-hydration.js';
export type ProjectionBinding={snapshot_id:string;dump_sha256:string;authority_sha256:string;content_authority_sha256:string;policy_epoch:string|number};
/** Fixed full-payload statements on the retained private source client. Plans
 * may be reused; every execution still reads current protected source rows. */
const hydrationStatements=new Map([
 [NATIVE_HYDRATION_SQL,'screenplay-native-hydration'],
 [GAMEPLAY_HYDRATION_SQL,'screenplay-gameplay-hydration'],
 [GAMEPLAY_WEAPON_HYDRATION_SQL,'screenplay-weapon-hydration'],
 [GAMEPLAY_KILL_HYDRATION_SQL,'screenplay-kill-hydration'],
 [MAP_CONTEXT_HYDRATION_SQL,'screenplay-map-context-hydration'],
]);
export function sourceHydrationQuery(db:Pick<PoolClient,'query'>){
 return (sql:string,values?:any[])=>{
  const name=hydrationStatements.get(sql);
  return name ? db.query({name,text:sql,values}) : db.query(sql,values);
 };
}
/** Optional enrichment must be probed before execution inside the shared RO
 * transaction: catching a PostgreSQL permission error cannot clear its aborted
 * state. A later grant change still aborts/refuses the whole build. */
export async function optionalHydrationQuery(db:{query:(sql:string,values?:any[])=>Promise<{rows:any[]}>}){
 const names=['serve.session_round_intervals','serve.gameplay_weapon_details','serve.gameplay_kill_details'];
 const result=await db.query(`SELECT name,CASE WHEN oid IS NULL THEN false ELSE has_schema_privilege(current_user,'serve','USAGE') AND has_table_privilege(current_user,oid,'SELECT') END AS readable
  FROM (SELECT name,to_regclass(name) AS oid FROM unnest($1::text[]) names(name)) relations`,[names]);
 const readable=new Set(result.rows.filter(r=>r.readable===true).map(r=>r.name));
 return async(sql:string,values:any[])=>{
  for(const name of names)if(sql.includes('FROM '+name+'\n')&&!readable.has(name))return {rows:[]};
  return db.query(sql,values);
 };
}
/** Offline hydration amortizes protected lookups across event-heavy demos.
 * Keep voice batches at the existing 100-clip bound: transcript hydration has
 * its own 20,000-word ceiling. Public reader page sizes are unchanged. */
export function* sourceHydrationBatches<T extends {key:{type:string}}>(keys:readonly T[]):Generator<T[]>{
 let start=0,voices=0;
 for(let end=0;end<keys.length;end++){
  if(end-start===1000 || (keys[end].key.type==='voice' && voices===100)){
   yield keys.slice(start,end);start=end;voices=0;
  }
  if(keys[end].key.type==='voice')voices++;
 }
 if(start<keys.length)yield keys.slice(start);
}
const stamp="to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS stamp,recorded_at::text AS recorded_at";
/** A partial proof builds one COMPLETE authorized demo, never an actor subset.
 * It cannot serve a wider scope. The receiver alone seals/selects after its own
 * source oracle, manifest and current-authority comparison. */
export async function renderAuthorizedDemo(source:Pool,binding:ProjectionBinding,demo:string,orderSource:Pool){
 const started=performance.now();
 const db=await source.connect();let sourceOpen=false;
 try{
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');sourceOpen=true;await db.query('SET LOCAL jit=off');
  const before=String((await db.query('SELECT epoch::text FROM serve.policy')).rows[0]?.epoch);
  const hydrateQuery=await optionalHydrationQuery({query:sourceHydrationQuery(db)});
  assert.equal((await db.query('SELECT snapshot_id FROM serve.snapshots WHERE snapshot_id=$1',[binding.snapshot_id])).rows.length,1,'Snapshot is not authorized');
  const input:ModelInput={demo,voice:[],chat:[],event:[],player_event:[],source_order:[]};
  const selects={voice:'map,clip_id AS id,demo_time_ms,source_ordinal,steam_id,round_number,',chat:'map,chat_id AS id,demo_time_ms,source_ordinal,steam_id,',event:'map,event_id AS id,kind,team,demo_time_ms,source_ordinal,actor_steam_id,target_steam_id,participants,',player_event:'event_id AS id,demo_time_ms,source_ordinal,native_name,participants,'};
  const relations={voice:'clips',chat:'player_chat',event:'gameplay_events',player_event:'player_events'};
  for(const kind of ['voice','chat','event','player_event'] as const){
   input[kind]=(await db.query(`SELECT ${selects[kind]}${stamp} FROM serve.${relations[kind]} WHERE snapshot_id=$1 AND demo_id=$2 LIMIT 50001`,[binding.snapshot_id,demo])).rows as ModelRow[];
   assert.ok(input[kind].length<=50000,'Scoped publication family bound exceeded');
  }
  const collectedAt=performance.now();
  // Builder-only order input is never granted to the public source reader.
  // Eligibility above comes exclusively from the actual restricted serving role.
  const receiptSql=`SELECT order_revision_id,order_digest,manifest_sha256,completeness,last_certain_tick,speech_revision_id,gameplay_revision_id,player_event_revision_id,chat_revision_id
   FROM catalog.screenplay_source_order_receipts WHERE snapshot_id=$1 AND demo_id=$2`;
  const receipts=(await orderSource.query(receiptSql,[binding.snapshot_id,demo])).rows;
  assert.equal(receipts.length,1,'Missing or ambiguous sealed source-order receipt');
  const receipt=receipts[0];
  const sourceMetadata=(await orderSource.query('SELECT map,session_at FROM catalog.screenplay_demo_metadata_builder WHERE snapshot_id=$1 AND demo_id=$2 AND speech_revision_id=$3',[binding.snapshot_id,demo,receipt.speech_revision_id])).rows;
  assert.equal(sourceMetadata.length,1,'Missing or ambiguous pinned demo metadata');
  const sourceDate=sourceMetadata[0].session_at;
  const listed=typeof sourceDate==='string'&&/(?:Z|[+-]\d\d:\d\d)$/.test(sourceDate)?Date.parse(sourceDate):NaN;
  const recorded_at=Number.isFinite(listed)?new Date(listed).toISOString():null;
  const sourceMap=sourceMetadata[0].map;
  const map=typeof sourceMap==='string'&&sourceMap.length>0?sourceMap:null;

  assert.match(receipt.order_digest,/^[a-f0-9]{64}$/);
  assert.match(receipt.manifest_sha256,/^[a-f0-9]{64}$/);
  assert.ok(receipt.completeness==='complete'&&receipt.last_certain_tick===null||receipt.completeness==='truncated'&&receipt.last_certain_tick!==null&&Number(receipt.last_certain_tick)<=4294967295&&Number.isSafeInteger(Number(receipt.last_certain_tick))&&Number(receipt.last_certain_tick)>=0,'Invalid source completeness');
  const sourceOrder=(await orderSource.query(`SELECT family,persisted_id,source_event_order,order_revision_id,order_digest
   FROM catalog.screenplay_source_order_builder WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_event_order LIMIT 50001`,[binding.snapshot_id,demo])).rows;
  assert.ok(sourceOrder.length<=50000,'Scoped source-order bound exceeded');
  const revisions=new Set(sourceOrder.map(r=>String(r.order_revision_id)+':'+r.order_digest));
  assert.ok(revisions.size<=1&&sourceOrder.every(r=>String(r.order_revision_id)===String(receipt.order_revision_id)&&r.order_digest===receipt.order_digest),'Source order receipt mismatch');
  input.source_order=sourceOrder;
  const orderedAt=performance.now();
  const querySource=(sql:string,values:unknown[])=>db.query(sql,values);
  const roster=(await db.query('SELECT demo_id,steam_id,first_seen_handle FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2 LIMIT 4097',[binding.snapshot_id,demo])).rows;
  assert.ok(roster.length<=4096,'Roster bound exceeded');
  const cast=await credits({query:querySource} as unknown as Pool,binding.snapshot_id,demo);
  const finality=(await db.query('SELECT source_kind,completeness,last_certain_tick,sidecar_sha256 FROM serve.player_event_source_finality WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_kind LIMIT 3',[binding.snapshot_id,demo])).rows;
  assert.ok(finality.length<=2&&new Set(finality.map(r=>r.source_kind)).size===finality.length,'Ambiguous source finality');
  for(const kind of ['voice','chat','event','player_event'] as const)for(const row of input[kind]){row.stamp=recorded_at;row.recorded_at=recorded_at;}
  const enrichedAt=performance.now();
  const completeKeys=modelKeys(input,true),hydratedById=new Map<string,Entry>();
  let hydrationBatches=0;
  for(const chunk of sourceHydrationBatches(completeKeys)){
   hydrationBatches++;
   const query=async(sql:string,values:unknown[])=>{
    if(sql.startsWith('WITH selected_voice'))return {rows:chunk.map(r=>({...r.key,transcript:null}))};
    if(sql.startsWith('SELECT demo_id,steam_id,first_seen_handle FROM serve.session_roster')){
     const ids=new Set((values[2] as string[]).map((steam,i)=>JSON.stringify([(values[1] as string[])[i],steam])));
     return {rows:roster.filter(r=>ids.has(JSON.stringify([r.demo_id,r.steam_id])))};
    }
    return hydrateQuery(sql,values);
   };
   const catalog=new PgScreenplayCatalog({query} as unknown as Pool,query);
   const hydrated=await catalog.entries(binding.snapshot_id,{demoId:demo},undefined,false,chunk.length,false,true,false);
   assert.equal(hydrated.length,chunk.length,'Unrenderable protected key; publication refuses');
   for(let i=0;i<chunk.length;i++){
    assert.deepEqual(hydrated[i].key,chunk[i].key);
    hydratedById.set(JSON.stringify([chunk[i].key.type,chunk[i].key.id]),hydrated[i]);
   }
  }
  const hydratedAt=performance.now();
  if(cast){cast.map=map;cast.recorded_at=recorded_at;}
  const variants=[false,true].map(events=>{
   const keys=events?completeKeys:modelKeys(input,false);
   const entries=keys.map(r=>{const entry=hydratedById.get(JSON.stringify([r.key.type,r.key.id]));assert.ok(entry,'Missing hydrated source identity');return {...entry,key:r.key} as Entry});
   return {variant:events?1:0,keys,entries};
  });
  assert.deepEqual((await orderSource.query(receiptSql,[binding.snapshot_id,demo])).rows,receipts,'Source order changed during projection');
  await db.query('COMMIT');sourceOpen=false;
  // Fresh statement snapshot; a build must not bless an authority changed while
  // reading its coherent source transaction. Outer receiver checks full sets.
  assert.equal((await db.query('SELECT snapshot_id FROM serve.snapshots WHERE snapshot_id=$1',[binding.snapshot_id])).rows.length,1,'Snapshot expired during build');
  const after=String((await db.query('SELECT epoch::text FROM serve.policy')).rows[0]?.epoch);
  // Epoch is audit-only: the supervising receiver compares semantic effective
  // policy/dump/grants, and must revalidate before sealing/selecting these rows.
  const rosterIds=new Set(roster.map(r=>r.steam_id as string));
  const metadata={recorded_at,map,active_players:rosterIds.size,average_players:averagePlayers(input,rosterIds),family_counts:{voice:input.voice.length,gameplay:input.event.length,native:input.player_event.length,chat:input.chat.length}};
  const finished=performance.now();
  const timings={source_collection_ms:collectedAt-started,order_metadata_ms:orderedAt-collectedAt,roster_cast_finality_ms:enrichedAt-orderedAt,hydration_ms:hydratedAt-enrichedAt,projection_and_guard_ms:finished-hydratedAt,total_ms:finished-started,hydration_batches:hydrationBatches};
  return {variants,receipt,cast,finality,before,after,metadata,timings};
 }catch(e){if(sourceOpen)await db.query('ROLLBACK').catch(()=>{});throw e}finally{db.release()}
}
const byteCompare=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
/** Current revision identities bound the search; protected source views alone
 * decide which candidates are visible. The receiver verifies full coverage. */
export async function authorizedDemoSet(source:Pool,snapshot:string,orderSource:Pool){
 const demos=new Set<string>();
 const candidates=(await orderSource.query('SELECT demo_id FROM catalog.screenplay_demo_candidates_builder WHERE snapshot_id=$1 LIMIT 10001',[snapshot])).rows;
 // Bound all candidates, including invisible ones, before individual probes.
 assert.ok(candidates.length<=10000,'Candidate demo-set bound exceeded');
 const seen=new Set<string>();
 for(const r of candidates){
  assert.ok(typeof r.demo_id==='string'&&r.demo_id.length>0);
  assert.ok(!seen.has(r.demo_id),'Ambiguous candidate demo');seen.add(r.demo_id);
  // Candidate rows only bound the search; protected source views decide visibility.
  const visible=(await source.query(`SELECT EXISTS(SELECT FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2)
   OR EXISTS(SELECT FROM serve.player_chat WHERE snapshot_id=$1 AND demo_id=$2)
   OR EXISTS(SELECT FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2)
   OR EXISTS(SELECT FROM serve.player_events WHERE snapshot_id=$1 AND demo_id=$2) AS visible`,[snapshot,r.demo_id])).rows;
  assert.equal(visible.length,1);assert.equal(typeof visible[0].visible,'boolean');
  if(visible[0].visible)demos.add(r.demo_id);
 }
 if(!demos.size)return [];
 const rows=(await orderSource.query('SELECT demo_id,session_at FROM catalog.screenplay_demo_metadata_builder WHERE snapshot_id=$1 AND demo_id=ANY($2::text[])',[snapshot,[...demos]])).rows;
 assert.equal(rows.length,demos.size,'Missing/ambiguous authorized demo metadata');
 assert.equal(new Set(rows.map(r=>r.demo_id)).size,demos.size,'Ambiguous authorized demo metadata');
 const listing=(v:unknown)=>{const n=typeof v==='string'&&/(?:Z|[+-]\d\d:\d\d)$/.test(v)?Date.parse(v):NaN;return Number.isFinite(n)?new Date(n).toISOString():'9999'};
 return rows.sort((a,b)=>byteCompare(listing(a.session_at),listing(b.session_at))||byteCompare(a.demo_id,b.demo_id)).map(r=>r.demo_id as string);
}
export async function assertProjectionBinding(source:Pool,binding:ProjectionBinding){
 const rows=(await source.query('SELECT dump_sha256,authority_sha256,content_authority_sha256,fresh_until>observed_at AS fresh FROM serve.screenplay_current_authority')).rows;
 assert.equal(rows.length,1,'Missing current build authority');
 for(const field of ['dump_sha256','authority_sha256','content_authority_sha256'] as const)assert.equal(rows[0][field],binding[field],'Build authority changed');
 assert.equal(rows[0].fresh,true,'Build authority expired');
 assert.equal((await source.query('SELECT snapshot_id FROM serve.snapshots WHERE snapshot_id=$1',[binding.snapshot_id])).rows.length,1,'Snapshot not current');
}
/** Current-only offline build. Commit one complete demo checkpoint at a time;
 * never retain archive payload arrays or hold a source snapshot through renewals.
 * The receiver independently verifies and seals after all writer roles close. */
export async function buildCurrentProjection(source:Pool,target:Pool,binding:ProjectionBinding,formatterRevision:string,orderSource:Pool,onlyDemo?:string){
 const timing=new ProjectionTimings();
 await assertProjectionBinding(source,binding);
 const authorized=await authorizedDemoSet(source,binding.snapshot_id,orderSource);
 if(onlyDemo!==undefined)assert.ok(authorized.includes(onlyDemo),'Demo is not presently authorized');
 const demos=onlyDemo===undefined?authorized:[onlyDemo];
 const scope=onlyDemo===undefined?{kind:'snapshot'}:{kind:'demo',demoId:onlyDemo};
 const demoSha=modelDigest([...demos].sort(byteCompare));
 const publication=modelDigest({schema:1,snapshot:binding.snapshot_id,dump:binding.dump_sha256,authority:binding.authority_sha256,content:binding.content_authority_sha256,formatterRevision,scope,expected_demo_sha256:demoSha});
 timing.discovery_ms=performance.now()-timing.started;
 const out=await target.connect();let open=false;
 try{
  await out.query(`INSERT INTO catalog.screenplay_publications(publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(publication_id) DO NOTHING`,[publication,binding.snapshot_id,binding.dump_sha256,binding.authority_sha256,binding.content_authority_sha256,formatterRevision,scope,demos.length,demoSha]);
  const parent=(await out.query('SELECT * FROM catalog.screenplay_publications WHERE publication_id=$1',[publication])).rows[0];
  assert.ok(parent&&['building','sealed'].includes(parent.state),'Current publication is not an identical resumable build');
  assert.equal(parent.expected_demo_sha256,demoSha);assert.equal(Number(parent.expected_demo_count),demos.length);
  const completed=(await out.query('SELECT demo_id,count(*) AS modes FROM catalog.screenplay_demos WHERE publication_id=$1 GROUP BY demo_id',[publication])).rows;
  assert.ok(completed.every(r=>Number(r.modes)===2),'Incomplete checkpoint modes');
  assert.deepEqual(completed.map(r=>r.demo_id).sort(byteCompare),demos.slice(0,completed.length).sort(byteCompare),'Demo checkpoints are not a contiguous source prefix');
  if(parent.state==='sealed'){
   assert.equal(completed.length,demos.length,'Sealed publication coverage differs');
   for(const demo of demos){
    const receipt=(await orderSource.query('SELECT order_revision_id,order_digest FROM catalog.screenplay_source_order_receipts WHERE snapshot_id=$1 AND demo_id=$2',[binding.snapshot_id,demo])).rows;
    const stored=(await out.query('SELECT order_revision_id,order_digest FROM catalog.screenplay_demos WHERE publication_id=$1 AND demo_id=$2 AND variant=1',[publication,demo])).rows;
    assert.deepEqual(stored.map(r=>[String(r.order_revision_id),r.order_digest]),receipt.map(r=>[String(r.order_revision_id),r.order_digest]),'Sealed source receipt changed');
   }
   await assertProjectionBinding(source,binding);
   return {publication_id:publication,manifest_sha256:parent.manifest_sha256,expected_demo_sha256:demoSha,entry_count:Number(parent.entry_count),member_count:Number(parent.member_count),scope,built_demos:0,reused_demos:demos.length,expected_demo_count:demos.length,sealed:true,unchanged:true,timings:timing.summary()};
  }
  const offsets=[0,0],rankers:ActorRanker[]=[];
  for(const variant of [0,1]){
   offsets[variant]=Number((await out.query('SELECT coalesce(max(entry_no),0) AS n FROM catalog.screenplay_entries WHERE publication_id=$1 AND variant=$2',[publication,variant])).rows[0].n);
   rankers[variant]=new ActorRanker((await out.query("SELECT steam_id,sides_count,own_count FROM catalog.screenplay_actors WHERE publication_id=$1 AND variant=$2 AND demo_id=''",[publication,variant])).rows);
  }
  let entriesCount=Number(parent.entry_count),memberCount=Number(parent.member_count),built=0,reused=0;
  for(const demo of demos){
   await assertProjectionBinding(source,binding);
   const existing=(await out.query('SELECT variant,order_revision_id,order_digest FROM catalog.screenplay_demos WHERE publication_id=$1 AND demo_id=$2 ORDER BY variant',[publication,demo])).rows;
   if(existing.length){
    assert.deepEqual(existing.map(r=>r.variant),[0,1],'Incomplete demo checkpoint');
    const receipt=(await orderSource.query('SELECT order_revision_id,order_digest FROM catalog.screenplay_source_order_receipts WHERE snapshot_id=$1 AND demo_id=$2',[binding.snapshot_id,demo])).rows;
    assert.equal(receipt.length,1,'Checkpoint source receipt disappeared');
    assert.ok(existing.every(r=>String(r.order_revision_id)===String(receipt[0].order_revision_id)&&r.order_digest===receipt[0].order_digest),'Checkpoint input changed');reused++;continue;
   }
   const collected=await renderAuthorizedDemo(source,binding,demo,orderSource);
   await assertProjectionBinding(source,binding);
   const writes:WriteTiming[]=[];
   await out.query('BEGIN');open=true;
   await out.query('INSERT INTO catalog.screenplay_demo_ids(publication_key,demo_id) SELECT publication_key,$2 FROM catalog.screenplay_publications WHERE publication_id=$1 ON CONFLICT(demo_id) DO NOTHING',[publication,demo]);
   const demoKeys=(await out.query('SELECT id FROM catalog.screenplay_demo_ids WHERE demo_id=$1',[demo])).rows;
   assert.equal(demoKeys.length,1,'Demo dictionary entry missing');
   const demoKey=demoKeys[0].id;
   for(const v of collected.variants){
    const writeStarted=performance.now();
    const offset=offsets[v.variant],ranker=rankers[v.variant];
    for(let n=0;n<v.keys.length;n+=100){
     const slice=v.keys.slice(n,n+100);
     const rows=slice.map((r,i)=>({entry_no:offset+n+i+1,source_event_order:r.source_event_order,session_order:r.key.session,demo_id:demo,time_ms:r.key.time,ordinal:r.key.ordinal,entry_type:r.key.type,entry_id:r.key.id,recorded_at:r.recorded_at,payload:unsignedEntry(v.entries[n+i])}));
     await out.query(`INSERT INTO catalog.screenplay_entries_store(publication_key,variant,entry_no,source_event_order,session_order,demo_key,time_ms,ordinal,entry_type,entry_id,recorded_at,payload)
      SELECT p.publication_key,$2,x.entry_no,x.source_event_order,x.session_order,$3,x.time_ms,x.ordinal,x.entry_type,x.entry_id,x.recorded_at,x.payload FROM catalog.screenplay_publications p CROSS JOIN jsonb_to_recordset($4::jsonb) AS x(entry_no bigint,source_event_order bigint,session_order text,time_ms bigint,ordinal bigint,entry_type text,entry_id text,recorded_at timestamptz,payload jsonb) WHERE p.publication_id=$1`,[publication,v.variant,demoKey,JSON.stringify(rows)]);
     const members=slice.flatMap((r,i)=>r.members.map(m=>({...m,...ranker.add(m,demo),entry_no:offset+n+i+1,demo_id:demo})));
     for(const m of members){
      assert.match(m.steam_id,/^[1-9][0-9]{16}$/,'Invalid Steam ID');
      assert.ok(BigInt(m.steam_id)>=76561197960265729n && BigInt(m.steam_id)<=76561202255233023n,'Invalid Steam ID');
     }
     if(members.length)await out.query(`INSERT INTO catalog.screenplay_members_store(publication_key,variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no)
      SELECT p.publication_key,$2,x.steam_id::bigint,x.entry_no,$3,x.requires_sides,x.roles,x.actor_no,x.own_no,x.demo_actor_no,x.demo_own_no FROM catalog.screenplay_publications p CROSS JOIN jsonb_to_recordset($4::jsonb) AS x(steam_id text,entry_no bigint,requires_sides boolean,roles text[],actor_no bigint,own_no bigint,demo_actor_no bigint,demo_own_no bigint) WHERE p.publication_id=$1`,[publication,v.variant,demoKey,JSON.stringify(members)]);
     entriesCount+=rows.length;memberCount+=members.length;
    }
    const entriesWrittenAt=performance.now();
    const actorRows=ranker.takeDemo(demo);
    for(let n=0;n<actorRows.length;n+=100)await out.query(`INSERT INTO catalog.screenplay_actors
     SELECT $1,$2,x.* FROM jsonb_to_recordset($3::jsonb) AS x(steam_id text,demo_id text,sides_count bigint,own_count bigint)
     ON CONFLICT(publication_id,variant,steam_id,demo_id) DO UPDATE SET sides_count=EXCLUDED.sides_count,own_count=EXCLUDED.own_count`,[publication,v.variant,JSON.stringify(actorRows.slice(n,n+100))]);
    const actorsWrittenAt=performance.now();
    await out.query('INSERT INTO catalog.screenplay_demos VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',[publication,v.variant,demo,v.keys.length?offset+1:null,v.keys.length?offset+v.keys.length:null,v.keys.length,collected.receipt.order_revision_id,collected.receipt.order_digest,collected.receipt.completeness,collected.receipt.last_certain_tick,collected.cast??null,JSON.stringify(collected.finality),collected.metadata.recorded_at,collected.metadata.map,collected.metadata.active_players,collected.metadata.family_counts,collected.metadata.average_players]);
    writes.push({variant:v.variant,entries_members_ms:entriesWrittenAt-writeStarted,actor_summaries_ms:actorsWrittenAt-entriesWrittenAt,marker_ms:performance.now()-actorsWrittenAt});
    offsets[v.variant]+=v.keys.length;
   }
   const commitStarted=performance.now();
   await out.query("UPDATE catalog.screenplay_publications SET entry_count=$2,member_count=$3,manifest_sha256=NULL WHERE publication_id=$1 AND state='building'",[publication,entriesCount,memberCount]);
   await out.query('COMMIT');open=false;built++;
   timing.record({source:collected.timings,writes,target_commit_ms:performance.now()-commitStarted});
  }
  await assertProjectionBinding(source,binding);
  assert.deepEqual(await authorizedDemoSet(source,binding.snapshot_id,orderSource),authorized,'Authorized demo set changed during build');
  await out.query('BEGIN');open=true;
  await out.query('SELECT publication_id FROM catalog.screenplay_publications WHERE publication_id=$1 FOR UPDATE',[publication]);
  const manifestStarted=performance.now();
  const manifestSha=await projectionManifest(out,publication);
  timing.manifest_ms=performance.now()-manifestStarted;
  await out.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$2 WHERE publication_id=$1 AND state='building'",[publication,manifestSha]);
  await out.query('COMMIT');open=false;
  await assertProjectionBinding(source,binding);
  return {publication_id:publication,manifest_sha256:manifestSha,expected_demo_sha256:demoSha,entry_count:entriesCount,member_count:memberCount,scope,built_demos:built,reused_demos:reused,expected_demo_count:demos.length,sealed:false,timings:timing.summary()};
 }catch(error){if(open)await out.query('ROLLBACK').catch(()=>{});throw error}finally{out.release()}
}
export async function buildDemoProjection(source:Pool,target:Pool,binding:ProjectionBinding,demo:string,formatterRevision:string,orderSource:Pool){
 return buildCurrentProjection(source,target,binding,formatterRevision,orderSource,demo);
}
