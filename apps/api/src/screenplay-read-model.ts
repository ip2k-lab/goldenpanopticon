import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {HttpError} from './catalog.js';
import type {PageKey} from './screenplay-catalog.js';
import type {UnsignedEntry} from './screenplay-read-model-payload.js';
import type {TranscriptScope} from './transcript-catalog.js';

export type ModelKind='voice'|'chat'|'event'|'player_event';
export type ModelRow={id:string;demo_time_ms:number|string|null;source_ordinal:number|string|null;stamp:string|null;recorded_at?:string|null;map?:string|null;steam_id?:string|null;round_number?:number|null;actor_steam_id?:string|null;target_steam_id?:string|null;participants?:{steam_id:string|null;role:string}[];native_name?:string;kind?:string;team?:string|null};
export type SourceOrder={family:'voice'|'gameplay'|'native'|'chat';persisted_id:string;source_event_order:number|string};
export type ModelInput={demo:string;voice:ModelRow[];chat:ModelRow[];event:ModelRow[];player_event:ModelRow[];source_order:SourceOrder[]};
export type ModelMember={steam_id:string;requires_sides:boolean;roles:string[]};
export type ModelKey={key:PageKey;source_event_order:number;recorded_at:string|null;members:ModelMember[]};

const steam=(s:unknown):s is string=>typeof s==='string'&&/^[1-9][0-9]{16}$/.test(s)&&BigInt(s)>=76561197960265729n&&BigInt(s)<=76561202255233023n;
export function requireSteamId(id:string){if(!steam(id))throw new HttpError(400,'Invalid Steam ID');return id}
export const keyTuple=(k:PageKey):[string,string,number,number,string,string]=>[k.session,k.demo,k.time,k.ordinal,k.type,k.id];
export const modelDigest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Extractor order is authoritative. Only eligibility filtering and dense public
 * ranks happen here; acoustic clocks and independent family counters never sort. */
export function modelKeys(input:ModelInput,events:boolean):ModelKey[]{
 const mapping={voice:'voice',event:'gameplay',player_event:'native',chat:'chat'} as const;
 const positions=new Map<string,number>(),seen=new Set<number>();
 for(const row of input.source_order){
  const n=Number(row.source_event_order),id=JSON.stringify([row.family,row.persisted_id]);
  if(!Number.isSafeInteger(n)||n<=0||seen.has(n)||positions.has(id))throw Error('Invalid or duplicate authoritative source order');
  seen.add(n);positions.set(id,n);
 }
 const position=(kind:ModelKind,row:ModelRow)=>{const n=positions.get(JSON.stringify([mapping[kind],row.id]));if(n===undefined)throw Error('Visible entry lacks authoritative source order');return n};
 const allKinds:ModelKind[]=['voice','chat','event','player_event'];
 // One complete-demo listing clock, independent of actor, page and event mode.
 const session=allKinds.flatMap(k=>input[k].flatMap(r=>r.stamp?[r.stamp]:[])).sort()[0]??'9999';
 for(const kind of allKinds)for(const row of input[kind])position(kind,row);
 const cues=new Map<string,Set<string>>();
 const voices=[...input.voice].sort((a,b)=>position('voice',a)-position('voice',b));
 for(let i=1;i<voices.length;i++){
  const own=voices[i],previous=voices[i-1];
  // A clockless immediate predecessor suppresses the cue: never skip backwards
  // to an older timed speaker, nor equate capture arrival to acoustic onset.
  const delta=own.demo_time_ms==null||previous.demo_time_ms==null?NaN:Number(own.demo_time_ms)-Number(previous.demo_time_ms);
  if(steam(own.steam_id)&&own.round_number!=null&&own.round_number===previous.round_number&&own.steam_id!==previous.steam_id&&Number.isFinite(delta)&&delta>=0&&delta<=30000){const set=cues.get(previous.id)??new Set();set.add(own.steam_id);cues.set(previous.id,set)}
 }
 const kinds:ModelKind[]=events?allKinds:['voice','chat'];
 const keys:ModelKey[]=[];
 for(const kind of kinds)for(const r of input[kind]){
  const members=new Map<string,{requires_sides:boolean;roles:Set<string>}>();
  const add=(id:unknown,role:string,cue=false)=>{if(!steam(id))return;const old=members.get(id);if(old){old.roles.add(role);old.requires_sides&&=cue}else members.set(id,{requires_sides:cue,roles:new Set([role])})};
  if(kind==='voice'||kind==='chat')add(r.steam_id,kind==='voice'?'own':'chat');
  if(kind==='event'){add(r.actor_steam_id,'actor');add(r.target_steam_id,'target')}
  if(kind==='event'||kind==='player_event')for(const p of r.participants??[])add(p.steam_id,p.role);
  if(kind==='voice')for(const id of cues.get(r.id)??[])add(id,'cue',true);
  keys.push({key:{session,demo:input.demo,time:0,ordinal:0,type:kind,id:r.id},source_event_order:position(kind,r),recorded_at:r.recorded_at??null,members:[...members].sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b))).map(([steam_id,m])=>({steam_id,requires_sides:m.requires_sides,roles:[...m.roles].sort()}))});
 }
 keys.sort((a,b)=>a.source_event_order-b.source_event_order);
 for(let i=0;i<keys.length;i++){if(i&&keys[i-1].source_event_order===keys[i].source_event_order)throw Error('Duplicate visible source identity');keys[i].key.time=i+1}
 return keys;
}
/** V1 only. Missing or mismatched authority refuses; there is no input-view fallback. */
export class PgScreenplayReadModel{
 constructor(private pool:Pool){}
 /** One indexed projection query, fetched in bounded chunks. The cursor is
  * transaction-local; neither payloads nor authorization survive the request. */
 async document(snapshot:string,events:boolean,scope:TranscriptScope,signal?:AbortSignal):Promise<UnsignedEntry[]>{
  signal?.throwIfAborted();
  if(scope.sides&&!scope.steamId)throw new HttpError(400,'Sides requires an actor');
  if(scope.steamId)requireSteamId(scope.steamId);
  if(!scope.demoId&&!scope.steamId&&!scope.day)throw new HttpError(400,'Choose a screenplay scope');
  const client=await this.pool.connect();
  try{
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   await client.query('SET LOCAL jit=off');
   const parents=(await client.query('SELECT publication_id,build_scope FROM serve.screenplay_publications WHERE snapshot_id=$1',[snapshot])).rows;
   if(parents.length!==1)throw new HttpError(503,'Current screenplay publication is not ready');
   const parent=parents[0],publication=String(parent.publication_id);
   if(parent.build_scope.kind!=='snapshot'&&(parent.build_scope.kind!=='demo'||scope.demoId!==parent.build_scope.demoId))throw new HttpError(400,'Scope exceeds this screenplay publication');
   const args:unknown[]=[publication,events?1:0],add=(v:unknown)=>{args.push(v);return '$'+args.length};
   const terms=['e.publication_id=$1','e.variant=$2'];
   let from='serve.screenplay_entries e';
   if(scope.steamId){
    const actor=add(scope.steamId),memberTerms=['m.publication_id=$1','m.variant=$2',`m.steam_id_key=${actor}::bigint`];
    if(!scope.sides)memberTerms.push('NOT m.requires_sides');
    if(scope.demoId)memberTerms.push(`m.demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=${add(scope.demoId)})`);
    // Retain the indexed actor membership scan as the outer side. Each payload
    // comes from the same protected publication and exact selected entry key.
    from=`(SELECT m.entry_no FROM serve.screenplay_members m WHERE ${memberTerms.join(' AND ')} ORDER BY m.entry_no${scope.day?'':' LIMIT 100001'}) selected CROSS JOIN LATERAL (SELECT e.* FROM serve.screenplay_entries e WHERE e.publication_id=$1 AND e.variant=$2 AND e.entry_no=selected.entry_no OFFSET 0) e`;
   }else if(scope.demoId){
    const range=(await client.query('SELECT first_entry_no,last_entry_no FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$3',[publication,events?1:0,scope.demoId])).rows[0];
    terms.push(`e.entry_no BETWEEN ${add(range?.first_entry_no??null)}::bigint AND ${add(range?.last_entry_no??null)}::bigint`);
   }
   if(scope.day){const day=add(scope.day+'T00:00:00Z');terms.push(`e.recorded_at>=${day}::timestamptz AND e.recorded_at<${day}::timestamptz+interval '24 hours'`)}
   await client.query(`DECLARE screenplay_document NO SCROLL CURSOR FOR SELECT e.payload FROM ${from} WHERE ${terms.join(' AND ')} ORDER BY e.entry_no LIMIT 100001`,args);
   // The measured largest current demo needs about 60 MiB of UTF-16 JSON.
   // Keep both representations bounded; 32 MiB rejected valid current data.
   const entries:UnsignedEntry[]=[];let utf8=0,utf16=0;
   for(;;){
    signal?.throwIfAborted();
    const rows=(await client.query('FETCH FORWARD 200 FROM screenplay_document')).rows;
    if(!rows.length)break;
    for(const row of rows){
     const entry=row.payload as UnsignedEntry;
     if(scope.steamId&&entry.type==='voice')entry.role=entry.line.steam_id===scope.steamId?'own':'cue';
     const encoded=JSON.stringify(entry);utf8+=Buffer.byteLength(encoded)+1;utf16+=(encoded.length+1)*2;
     if(entries.length>=100000||utf8>64*1024*1024||utf16>64*1024*1024)throw new HttpError(413,'Screenplay document exceeds collection budget');
     entries.push(entry);
    }
   }
   signal?.throwIfAborted();
   await client.query('COMMIT');
   if(!(await client.query('SELECT 1 FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows.length)throw new HttpError(409,'Screenplay authority expired');
   return entries;
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error}finally{client.release()}
 }
 async credits(publication:string,demo:string){
  const rows=(await this.pool.query('SELECT credits FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=1 AND demo_id=$2',[publication,demo])).rows;
  if(!(await this.pool.query('SELECT 1 FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows.length)throw new HttpError(409,'Screenplay authority expired');
  if(!rows[0]?.credits)return undefined;
  return rows[0].credits;
 }
 private async dayPage(publication:string,events:boolean,scope:TranscriptScope,key:PageKey|undefined,reverse:boolean,limit:number){
  const parent=(await this.pool.query('SELECT build_scope FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows[0];
  if(!parent)throw new HttpError(409,'Screenplay publication is not currently authorized');
  if(parent.build_scope.kind==='demo'&&scope.demoId!==parent.build_scope.demoId)throw new HttpError(400,'Scope exceeds this screenplay publication');
  const args:unknown[]=[publication,events?1:0,scope.day+'T00:00:00Z'];
  let join='',count='d.entry_count',where='';
  if(scope.steamId){args.push(scope.steamId);join=' LEFT JOIN serve.screenplay_actors a ON a.publication_id=d.publication_id AND a.variant=d.variant AND a.demo_id=d.demo_id AND a.steam_id=$4';count=scope.sides?'coalesce(a.sides_count,0)':'coalesce(a.own_count,0)'}
  if(scope.demoId){args.push(scope.demoId);where=' AND d.demo_id=$'+args.length}
  const demos=(await this.pool.query(`SELECT d.demo_id,${count} AS n FROM serve.screenplay_demos d${join} WHERE d.publication_id=$1 AND d.variant=$2 AND d.recorded_at>=$3::timestamptz AND d.recorded_at<$3::timestamptz+interval '24 hours'${where} ORDER BY d.first_entry_no NULLS LAST,d.demo_id COLLATE "C"`,args)).rows.filter(r=>Number(r.n)>0);
  const total=demos.reduce((n,r)=>n+Number(r.n),0),cursor=key?demos.findIndex(r=>r.demo_id===key.demo):-1;
  if(key&&cursor<0)throw new HttpError(400,'Cursor is outside day scope');
  const entries:UnsignedEntry[]=[];let first:{index:number;previous:boolean}|undefined,last:{index:number;next:boolean}|undefined;
  for(let i=key?cursor:reverse?demos.length-1:0;i>=0&&i<demos.length&&entries.length<limit;i+=reverse?-1:1){
   const part=await this.page(publication,events,{...scope,day:undefined,demoId:demos[i].demo_id},key&&i===cursor?key:undefined,reverse,limit-entries.length);
   if(!part.entries.length)continue;
   if(reverse){entries.unshift(...part.entries);first={index:i,previous:part.previous};last??={index:i,next:part.next}}
   else{entries.push(...part.entries);first??={index:i,previous:part.previous};last={index:i,next:part.next}}
  }
  if(!(await this.pool.query('SELECT 1 FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows.length)throw new HttpError(409,'Screenplay authority expired');
  return {entries,previous:!!first&&(first.previous||first.index>0),next:!!last&&(last.next||last.index<demos.length-1),total};
 }
 async page(publication:string,events:boolean,scope:TranscriptScope,key:PageKey|undefined,reverse=false,limit=100):Promise<{entries:UnsignedEntry[];previous:boolean;next:boolean;total:number}>{
  if(scope.sides&&!scope.steamId)throw new HttpError(400,'Sides requires an actor');
  if(scope.steamId)requireSteamId(scope.steamId);
  if(!Number.isInteger(limit)||limit<1||limit>250)throw new HttpError(400,'Invalid screenplay page size');
  if(scope.day)return this.dayPage(publication,events,scope,key,reverse,limit);
  const client=await this.pool.connect();
  try{
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await client.query('SET LOCAL jit=off');
   const p=(await client.query('SELECT publication_id,snapshot_id,build_scope FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows[0];
   if(!p)throw new HttpError(409,'Screenplay publication is not currently authorized');
   if(p.build_scope.kind==='demo'&&scope.demoId!==p.build_scope.demoId)throw new HttpError(400,'Scope exceeds this screenplay publication');
   const variant=events?1:0;
   let count:number,demoRange:any,actorPage:{field:string;count:number;cursor?:bigint}|undefined;
   const actorRanks=new Map<string,bigint>();
   if(scope.demoId&&!scope.steamId&&!scope.day){demoRange=(await client.query('SELECT first_entry_no,last_entry_no,entry_count FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$3',[publication,variant,scope.demoId])).rows[0]??{first_entry_no:null,last_entry_no:null,entry_count:0};count=Number(demoRange.entry_count)}
   else if(scope.steamId&&!scope.day){
    const summary=(await client.query('SELECT sides_count,own_count FROM serve.screenplay_actors WHERE publication_id=$1 AND variant=$2 AND steam_id=$3 AND demo_id=$4',[publication,variant,scope.steamId,scope.demoId??''])).rows[0];
    count=Number(summary?.[scope.sides?'sides_count':'own_count']??0);
    actorPage={field:scope.demoId?(scope.sides?'demo_actor_no':'demo_own_no'):(scope.sides?'actor_no':'own_no'),count};
   }
   else{
    count=Number((await client.query('SELECT coalesce(sum(entry_count),0) AS n FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2',[publication,variant])).rows[0].n);
    demoRange={first_entry_no:count?'1':null,last_entry_no:count?String(count):null,entry_count:count};
   }
   let cursorBoundary:bigint|undefined;
   if(key){
    if(scope.demoId&&key.demo!==scope.demoId)throw new HttpError(400,'Cursor is outside demo scope');
    const cursor=(await client.query(`SELECT entry_no FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2
      AND (session_order,demo_id,time_ms,ordinal,entry_type,entry_id)=($3::text COLLATE "C",$4::text COLLATE "C",$5::bigint,$6::bigint,$7::text COLLATE "C",$8::text COLLATE "C")`,[publication,variant,...keyTuple(key)])).rows;
    if(cursor.length!==1)throw new HttpError(400,'Cursor is not an entry in this screenplay publication');
    if(actorPage){
     const memberArgs:unknown[]=[publication,variant,scope.steamId,cursor[0].entry_no];
     const demo=scope.demoId?(memberArgs.push(scope.demoId),' AND demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$5)'):'';
     const member=(await client.query(`SELECT ${actorPage.field} AS rank FROM serve.screenplay_members WHERE publication_id=$1 AND variant=$2 AND steam_id_key=$3::bigint AND entry_no=$4${demo}`,memberArgs)).rows[0];
     if(member?.rank==null)throw new HttpError(400,'Cursor is outside actor scope');
     actorPage.cursor=BigInt(member.rank)+(reverse?-1n:1n);
    }
    const boundary=BigInt(cursor[0].entry_no)+(reverse?-1n:1n);
    cursorBoundary=boundary;
   }
   // entry_no is assigned once in exact complete-key order. Scope predicates do
   // not recompute clocks, role joins or condition ordinals while paging.
   let rows:{entry_no:string;payload:UnsignedEntry}[]=[];
   if(demoRange){
    const range=demoRange;
    if(range?.first_entry_no!=null){
     const first=BigInt(range.first_entry_no),last=BigInt(range.last_entry_no);
     const boundary=cursorBoundary??(reverse?last:first);
     const low=reverse?(boundary-BigInt(limit)>first?boundary-BigInt(limit):first):(boundary>first?boundary:first);
     const high=reverse?(boundary<last?boundary:last):(low+BigInt(limit)<last?low+BigInt(limit):last);
     if(low<=high){
      const args:unknown[]=[publication,variant,String(low),String(high)];
      const demo=scope.demoId?(args.push(scope.demoId),' AND demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$5)'):'';
      rows=(await client.query(`SELECT entry_no,payload FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2${demo} AND entry_no BETWEEN $3::bigint AND $4::bigint ORDER BY entry_no ${reverse?'DESC':'ASC'}`,args)).rows;
     }
    }
   }else if(actorPage){
    const boundary=actorPage.cursor??BigInt(reverse?count:1);
    const low=reverse?(boundary-BigInt(limit)>1n?boundary-BigInt(limit):1n):boundary;
    const high=reverse?boundary:(boundary+BigInt(limit)<BigInt(count)?boundary+BigInt(limit):BigInt(count));
    if(low<=high&&high>0){
     const args:unknown[]=[publication,variant,scope.steamId,String(low),String(high)];
     const demo=scope.demoId?(args.push(scope.demoId),' AND demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$6)'):'';
     const selected=(await client.query(`SELECT entry_no,${actorPage.field} AS rank FROM serve.screenplay_members WHERE publication_id=$1 AND variant=$2 AND steam_id_key=$3::bigint${demo} AND ${actorPage.field} BETWEEN $4::bigint AND $5::bigint ORDER BY ${actorPage.field} ${reverse?'DESC':'ASC'}`,args)).rows;
     for(const row of selected)actorRanks.set(String(row.entry_no),BigInt(row.rank));
     if(selected.length)rows=(await client.query(`SELECT entry_no,payload FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2 AND entry_no=ANY($3::bigint[]) ORDER BY entry_no ${reverse?'DESC':'ASC'}`,[publication,variant,selected.map(r=>r.entry_no)])).rows;
    }
   }else throw Error('Missing indexed screenplay scope');
   rows.splice(limit);if(reverse)rows.reverse();
   const entries:UnsignedEntry[]=rows.map(r=>r.payload);
   if(scope.steamId)for(const e of entries)if(e.type==='voice')e.role=e.line.steam_id===scope.steamId?'own':'cue';
   const probe=async(op:string,n:unknown)=>{
    if(demoRange)return op==='<'?BigInt(String(n))>BigInt(demoRange.first_entry_no):BigInt(String(n))<BigInt(demoRange.last_entry_no);
    if(actorPage){const rank=actorRanks.get(String(n));if(rank===undefined)throw Error('Missing selected actor rank');return op==='<'?rank>1n:rank<BigInt(actorPage.count)};
    throw Error('Missing indexed screenplay navigation scope');
   };
   const previous=rows.length?await probe('<',rows[0].entry_no):false,next=rows.length?await probe('>',rows.at(-1)!.entry_no):false;
   await client.query('COMMIT');
   // Recheck in a fresh statement snapshot, rather than the old repeatable-read
   // snapshot, before releasing a response collected during a policy change.
   if(!(await client.query('SELECT 1 FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows.length)throw new HttpError(409,'Screenplay authority expired');
   return {entries,previous,next,total:count};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
 }
}
