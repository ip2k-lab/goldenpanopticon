import {publishedWordCloud,publishedWordOccurrences} from './word-index.js';
import type {Pool} from 'pg';
import {HttpError} from './catalog.js';
import type {Entry,PageKey,ScreenplayCatalog,ScreenplayPage,TextRow} from './screenplay-catalog.js';
import type {TranscriptScope} from './transcript-catalog.js';
import {isPlayerAction} from './screenplay-player-events.js';
import {PgScreenplayReadModel,keyTuple,requireSteamId} from './screenplay-read-model.js';

/** Normal route adapter for the sole current sealed projection. Authority is the
 * shared backend observer; its opaque result, never raw hashes, binds tickets. */
export class PgScreenplayProjectionCatalog implements ScreenplayCatalog {
 private model:PgScreenplayReadModel;
 constructor(private pool:Pool,private authority:{current():Promise<string>}){this.model=new PgScreenplayReadModel(pool)}
 wordCloud(snapshot:string,scope:TranscriptScope){return publishedWordCloud(this.pool,snapshot,scope)}
 wordOccurrences(snapshot:string,scope:TranscriptScope,word:string,key:PageKey|undefined,skip:number,limit:number){return publishedWordOccurrences(this.pool,snapshot,scope,word,key,skip,limit)}
 contentAuthority(){return this.authority.current()}
 documentPublication(snapshot:string,scope:TranscriptScope){return this.publication(snapshot,scope)}
 async document(snapshot:string,scope:TranscriptScope,showEvents:boolean,compact=false,signal?:AbortSignal){
  const entries=await this.model.document(snapshot,showEvents,scope,signal);
  if(compact)for(const entry of entries)if(entry.type==='event'&&!isPlayerAction(entry.event))delete (entry.event as Partial<typeof entry.event>).round_time_basis;
  return entries;
 }
 private async publication(snapshot?:string,scope?:TranscriptScope,db:Pick<Pool,'query'>=this.pool){
  const rows=(await db.query("SELECT publication_id,snapshot_id,build_scope FROM serve.screenplay_publications WHERE ($1::bigint IS NULL OR snapshot_id=$1)",[snapshot??null])).rows;
  if(rows.length!==1||!['snapshot','demo'].includes(rows[0].build_scope?.kind))throw new HttpError(503,'Current screenplay publication is not ready');
  if(scope&&rows[0].build_scope.kind==='demo'&&scope.demoId!==rows[0].build_scope.demoId)throw new HttpError(400,'Scope exceeds this screenplay publication');
  return String(rows[0].publication_id);
 }
 private async current(publication:string){
  if(!(await this.pool.query('SELECT 1 FROM serve.screenplay_publications WHERE publication_id=$1',[publication])).rows.length)throw new HttpError(409,'Screenplay authority expired');
 }
 async entriesPage(snapshot:string,scope:TranscriptScope,key:PageKey|undefined,reverse:boolean,limit:number,showEvents=true,compact=false){
  const publication=await this.publication(snapshot,scope);
  const result=await this.model.page(publication,showEvents,scope,key,reverse,limit);
  // Current compact gameplay intentionally omits this field; native DTOs keep
  // their independently contracted timing provenance.
  if(compact)for(const entry of result.entries)if(entry.type==='event'&&!isPlayerAction(entry.event))delete (entry.event as Partial<typeof entry.event>).round_time_basis;
  // All family capabilities are required by this current sealed publication.
  // Reuse only this request's observation; the route rechecks the exact parent
  // after projection rather than issuing the same lookup once per family.
  return {...result,publication:{gameplay:true,playerEvents:true,chats:true,mapContext:true,
   assertCurrent:()=>this.current(publication)}};
 }
 async credits(snapshot:string,demo:string){return this.model.credits(await this.publication(snapshot,{demoId:demo}),demo)}
 async totalEntries(snapshot:string,scope:TranscriptScope,showEvents=true){return (await this.entriesPage(snapshot,scope,undefined,false,1,showEvents)).total}
 async exists(snapshot:string,scope:TranscriptScope,key:PageKey,reverse:boolean,showEvents=true){return (await this.entriesPage(snapshot,scope,key,reverse,1,showEvents)).entries.length>0}
 // All three family relations are required build inputs in current V1. Their
 // effective access is part of the live authority, including valid empty input.
 async eventsAvailable(){await this.publication();return true}
 async playerEventsAvailable(){await this.publication();return true}
 async chatsAvailable(){await this.publication();return true}
 async mapContextAvailable(){await this.publication();return true}
 /** Recent voice and word scans share the same publication chronology. They do
  * not query source families, reconstruct ordering or hydrate private media. */
 private async voiceRows(db:Pick<Pool,'query'>,publication:string,scope:TranscriptScope,key:PageKey|undefined,descending:boolean,limit:number):Promise<Extract<Entry,{type:'voice'}>[]>{
  if(!Number.isInteger(limit)||limit<1||limit>251)throw new HttpError(400,'Invalid screenplay page size');
  if(scope.steamId)requireSteamId(scope.steamId);
  const args:unknown[]=[publication],add=(v:unknown)=>{args.push(v);return '$'+args.length};
  const outer=scope.steamId?'m':'e';
  const terms=[`${outer}.publication_id=$1`,`${outer}.variant=0`];
  if(!scope.steamId)terms.push("e.entry_type='voice'");
  if(scope.demoId)terms.push(`${scope.steamId?'m':'e'}.demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=0 AND demo_id=${add(scope.demoId)})`);
  if(scope.day){const day=add(scope.day+'T00:00:00Z');terms.push(`e.recorded_at>=${day}::timestamptz AND e.recorded_at<${day}::timestamptz+interval '24 hours'`)}
  // Keep the limited actor index as the outer scan.  A plain join through the
  // two protected views can repeatedly scan the global voice index per member.
  const entryKeys=`serve.screenplay_${scope.demoId?'demo_':''}entry_keys${descending?'_reverse':''}`;
  const memberKeys=`serve.screenplay_${scope.demoId?'demo_':''}member_keys${descending?'_reverse':''}`;
  const from=scope.steamId?`${memberKeys} m CROSS JOIN LATERAL
   (SELECT e.* FROM ${entryKeys} e WHERE e.publication_id=m.publication_id AND e.variant=m.variant AND e.entry_no=m.entry_no AND e.entry_type='voice' OFFSET 0) e`:`${entryKeys} e`;
  if(scope.steamId){terms.push('m.steam_id_key='+add(scope.steamId)+'::bigint');terms.push("m.roles @> ARRAY['own']::text[]");}
  if(key){
   const cursor=(await db.query('SELECT entry_no FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=0 AND (session_order,demo_id,time_ms,ordinal,entry_type,entry_id)=($2::text COLLATE "C",$3::text COLLATE "C",$4::bigint,$5::bigint,$6::text COLLATE "C",$7::text COLLATE "C")',[publication,...keyTuple(key)])).rows;
   if(cursor.length!==1)throw new HttpError(400,'Cursor is not in this screenplay publication');
   terms.push(`${outer}.entry_no${descending?'<':'>'}${add(cursor[0].entry_no)}`);
  }
  const direction=descending?'DESC':'ASC';
  const rows=(await db.query(`WITH selected AS MATERIALIZED (SELECT ${outer}.entry_no FROM ${from} WHERE ${terms.join(' AND ')} ORDER BY ${outer}.entry_no ${direction} LIMIT ${add(limit)}) SELECT e.payload FROM selected s CROSS JOIN LATERAL (SELECT e.payload FROM serve.screenplay_entries e WHERE e.publication_id=$1 AND e.variant=0 AND e.entry_no=s.entry_no OFFSET 0) e ORDER BY s.entry_no ${direction}`,args)).rows;
  return rows.map(r=>r.payload as Extract<Entry,{type:'voice'}>);
 }
 private async voices(snapshot:string,scope:TranscriptScope,key:PageKey|undefined,descending:boolean,limit:number){
  const publication=await this.publication(snapshot,scope);
  const entries=await this.voiceRows(this.pool,publication,scope,key,descending,limit);
  await this.current(publication);return entries;
 }
 /** One request-local parent and connection for a recent-voice page. Fetch the
  * extra boundary row with the page instead of reopening the pool for a next
  * probe. The route rechecks this exact parent after projecting signed URLs. */
 async recentEntriesPage(snapshot:string,scope:TranscriptScope,key:PageKey|undefined,reverse:boolean,limit:number):Promise<ScreenplayPage>{
  if(!Number.isInteger(limit)||limit<1||limit>100)throw new HttpError(400,'Invalid screenplay page size');
  const client=await this.pool.connect();
  try{
   const ownScope={...scope,sides:false},publication=await this.publication(snapshot,ownScope,client);
   const rows=await this.voiceRows(client,publication,ownScope,key,!reverse,limit+1);
   const more=rows.length>limit,entries=rows.slice(0,limit);
   if(reverse)entries.reverse();
   // With no boundary, the selected first page has no entries on its other side.
   const opposite=key&&entries.length
    ?(await this.voiceRows(client,publication,ownScope,reverse?entries.at(-1)!.key:entries[0].key,reverse,1)).length>0:false;
   return {entries,previous:reverse?more:opposite,next:reverse?opposite:more,
    publication:{gameplay:false,playerEvents:false,chats:false,mapContext:false,
     assertCurrent:()=>this.current(publication)}};
  }finally{client.release()}
 }
 async entries(snapshot:string,scope:TranscriptScope,key:PageKey|undefined,reverse:boolean,limit:number,recent=false,showEvents=true,compact=false):Promise<Entry[]>{
  if(recent)return this.voices(snapshot,{...scope,sides:false},key,!reverse,limit);
  // This adapter always offers entriesPage to the ordinary screenplay handler.
  const page=await this.entriesPage(snapshot,scope,key,reverse,limit,showEvents,compact);
  return reverse?page.entries.reverse():page.entries;
 }
 async texts(snapshot:string,scope:TranscriptScope,key:PageKey|undefined,limit:number):Promise<TextRow[]>{
  return (await this.voices(snapshot,{...scope,sides:false},key,false,limit)).map(e=>({key:e.key,clip_id:e.line.clip_id,transcript:e.line.transcript??''}));
 }
 cloudTexts(snapshot:string,scope:TranscriptScope,key:PageKey|undefined,limit:number){return this.texts(snapshot,scope,key,limit)}
 async locateClip(snapshot:string,scope:TranscriptScope,clipId:string,limit:number,showEvents=true){
  if(!scope.demoId||scope.day||scope.steamId)throw new HttpError(400,'Clip navigation requires one complete demo');
  if(!Number.isInteger(limit)||limit<1||limit>250)throw new HttpError(400,'Invalid screenplay page size');
  const publication=await this.publication(snapshot,scope),variant=showEvents?1:0;
  const target=(await this.pool.query("SELECT entry_no FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2 AND demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$3) AND entry_type='voice' AND entry_id=$4",[publication,variant,scope.demoId,clipId])).rows[0];
  const range=(await this.pool.query('SELECT first_entry_no,last_entry_no FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$3',[publication,variant,scope.demoId])).rows[0];
  if(!target||!range){await this.current(publication);return undefined}
  const index=(BigInt(target.entry_no)-BigInt(range.first_entry_no))/BigInt(limit),boundary=BigInt(range.first_entry_no)+index*BigInt(limit)-1n;
  let key:PageKey|undefined;
  if(index>0n){const row=(await this.pool.query('SELECT payload FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2 AND entry_no=$3',[publication,variant,String(boundary)])).rows[0];if(!row)throw new HttpError(409,'Screenplay clip boundary is unavailable');key=row.payload.key}
  await this.current(publication);return {key,page_index:Number(index)};
 }
}
