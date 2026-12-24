import { requirePublicOrigin } from './public-origin.js';
/** Bounded physical paper reads. Generated files are admitted offline into a
 * separate, root-owned readable directory; the receiver's private receipts and
 * prepared source are never read by the serving process. */
import { constants } from 'node:fs';
import { paperFileKinds, paperPhase, paperRequest } from './paper-timing.js';
import { Readable, pipeline } from 'node:stream';
import { demoPaperClock, type DemoCover } from './demo-paper-clock.js';
import { open, lstat, type FileHandle } from 'node:fs/promises';
import { resolve, sep, relative } from 'node:path';
import { createGzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { HttpError, type Filters } from './catalog.js';
import type { Entry } from './screenplay-catalog.js';
import { requireSteamId } from './screenplay-read-model.js';
import type { TranscriptScope } from './transcript-catalog.js';

const unzip=promisify(gunzip),hex=/^[a-f0-9]{64}$/;
const maxPageBytes=4*1024*1024,maxReferences=10000;
const maxContentsBytes=8*1024*1024,maxContentsItems=50000,maxContentsLabel=512;
const dateAlphabet='0123456789 :ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const minCompressedPdfBytes=256*1024;
function acceptsGzip(header:string|undefined):boolean {
 if(!header)return false;
 let explicit:number|undefined,wildcard:number|undefined;
 for(const part of header.split(',')){
  const [rawName,...params]=part.trim().toLowerCase().split(';');
  const name=rawName.trim();
  if(name!=='gzip'&&name!=='*')continue;
  const q=params.map(p=>p.trim()).find(p=>p.startsWith('q='));
  const quality=q===undefined?1:Number(q.slice(2));
  const valid=Number.isFinite(quality)&&quality>=0&&quality<=1?quality:0;
  if(name==='gzip')explicit=valid;else wildcard=valid;
 }
 return (explicit??wildcard??0)>0;
}
export type PaperVariant='expanded'|'compact';
export type PaperPage={number:number;elements:Record<string,unknown>[];castAvatars?:{steamId:string;x:number;y:number;size:number}[]};
export type PaperPins={publicationId:string;sourcePublicationId:string;sourceDigest:string;layoutDigest:string};
export type PaperManifest=PaperPins & {version:1;scope:TranscriptScope;variant:PaperVariant;policyRevision:string;totalPages:number;totalEntries:number;pdfBytes:number;cover?:DemoCover};
/** Table-of-contents stops; maps carry their session instant for readers. */
export type PaperContentsItem={kind:'map'|'round'|'capture';label:string;recordedAt?:string|null;pageNumber:number;entryIndex:number};
/** Byte offsets of the fixed-width UTC clocks that open actor-sides map headings. */
export type PaperHeadingDates={glyphs:Record<string,string>;fields:{offset:number;recordedAt:string}[]};
export type PaperContents={items:PaperContentsItem[];headingDates?:PaperHeadingDates};
const instant=(value:unknown):value is string=>typeof value==='string'&&value.length<=64&&Number.isFinite(Date.parse(value));
/** The viewer's clock replaces the UTC clock only at equal width. */
export function localClock(recordedAt:string,timeZone:string){
 const canonical=demoPaperClock({map:null,recordedAt},'UTC').title,local=demoPaperClock({map:null,recordedAt},timeZone).title;
 return {canonical,local:local.length===canonical.length?local:canonical};
}
/** Substitute the viewer's clock on dated map headings. Fail closed when a
 * marked heading does not begin with its canonical UTC clock. */
export function localizePaperPage(page:PaperPage,timeZone:string){
 for(const e of page.elements){
  if(e.kind!=='text'||e.recordedAt===undefined)continue;
  const {canonical,local}=localClock(e.recordedAt as string,timeZone);
  if(typeof e.text!=='string'||!e.text.startsWith(canonical+' '))unavailable();
  e.text=local+e.text.slice(canonical.length);
 }
}
function validGlyphs(glyphs:unknown):glyphs is Record<string,string>{
 if(!glyphs||typeof glyphs!=='object'||Array.isArray(glyphs))return false;
 const g=glyphs as Record<string,unknown>;
 return [...dateAlphabet].every(c=>typeof g[c]==='string'&&/^[a-f0-9]{4}$/i.test(g[c] as string));
}
/** contents.json: bounded, ordered by sheet, and pointing inside this book. */
export function paperContents(value:unknown,m:Pick<PaperManifest,'totalPages'|'totalEntries'|'pdfBytes'>,sides:boolean):PaperContents{
 const v=value as Record<string,unknown>|null;
 if(!v||typeof v!=='object'||v.version!==1||!Array.isArray(v.items)||v.items.length>maxContentsItems)unavailable();
 const items=(v.items as Record<string,unknown>[]).map(item=>{
  if(!item||typeof item!=='object'||!['map','round','capture'].includes(item.kind as string)||typeof item.label!=='string'||
   !item.label||item.label.length>maxContentsLabel||!uint(item.pageNumber)||item.pageNumber<1||item.pageNumber>m.totalPages||
   !uint(item.entryIndex)||item.entryIndex>=m.totalEntries||
   (item.kind==='map'?item.recordedAt!==null&&!instant(item.recordedAt):item.recordedAt!==undefined))unavailable();
  return {kind:item.kind,label:item.label,...(item.kind==='map'&&{recordedAt:item.recordedAt}),pageNumber:item.pageNumber,entryIndex:item.entryIndex} as PaperContentsItem;
 });
 if(items.some((item,i)=>i>0&&item.pageNumber<items[i-1].pageNumber))unavailable();
 if(v.headingDates===undefined)return {items};
 const h=v.headingDates as Record<string,unknown>;
 if(!sides||!h||typeof h!=='object'||!validGlyphs(h.glyphs)||!Array.isArray(h.fields)||!h.fields.length||h.fields.length>maxContentsItems)unavailable();
 const fields=(h.fields as Record<string,unknown>[]).map(f=>{
  if(!f||!uint(f.offset,16*1024**3)||!instant(f.recordedAt)||(f.offset as number)+68>m.pdfBytes)unavailable();
  return {offset:f.offset as number,recordedAt:f.recordedAt as string};
 });
 if(fields.some((f,i)=>i>0&&f.offset<fields[i-1].offset+68))unavailable();
 return {items,headingDates:{glyphs:h.glyphs,fields}};
}
export type PaperBinding={kind:'transcript';snapshot:string;expires:string;epoch:string;scope:TranscriptScope;filters:Filters;showEvents?:boolean;contentAuthority?:string};
export interface PaperCatalog {
 publication(snapshot:string,scope:TranscriptScope):Promise<string>;
 totalEntries(publication:string,scope:TranscriptScope,variant:PaperVariant):Promise<number>;
 entries(publication:string,scope:TranscriptScope,variant:PaperVariant,indices:number[],maxBytes?:number):Promise<{index:number;entry:Entry}[]>;
 locate(publication:string,scope:TranscriptScope,variant:PaperVariant,clipId:string):Promise<number|undefined>;
}
const uint=(value:unknown,max=0xfffffffe):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=max;
function unavailable():never{throw new HttpError(503,'Prepared paper unavailable')}
function sameScope(a:TranscriptScope,b:TranscriptScope){return a.steamId===b.steamId&&a.demoId===b.demoId&&!!a.sides===!!b.sides&&!a.day&&!b.day}

/** Only fixed filenames below validated scope components are accepted. Refuse
 * symlinks, mutable files and non-root ownership, including parent directories. */
export class ScreenplayPaperFiles {
 private publicOrigin:string;
 constructor(private root:string,private layoutDigest:string,publicOrigin:unknown,private ownerUid=0){
  this.publicOrigin=requirePublicOrigin(publicOrigin);
  if(!hex.test(layoutDigest))throw Error('Invalid paper layout digest');
 }
 private async file(key:string):Promise<{file:FileHandle;size:number}>{
  return paperPhase('paper.file.open',async()=>{
  const root=resolve(this.root),path=resolve(root,key),rel=relative(root,path);
  if(!rel||rel.startsWith('..'+sep)||rel==='..'||path===root)unavailable();
  const paths=[root,...rel.split(sep).slice(0,-1).map((_,i)=>resolve(root,...rel.split(sep).slice(0,i+1)))];
  for(const parent of paths){const s=await lstat(parent);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==this.ownerUid||(s.mode&0o022))unavailable()}
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const s=await file.stat();if(!s.isFile()||s.uid!==this.ownerUid||(s.mode&0o022)||!Number.isSafeInteger(s.size))unavailable();return {file,size:s.size}}
  catch(error){await file.close();throw error}
  },paperFileKinds.find(kind=>key.endsWith('/'+kind)));
 }
 private async json(key:string,limit=65536){
  const {file,size}=await this.file(key);
  try{if(size>limit)unavailable();return JSON.parse((await file.readFile()).toString('utf8')) as Record<string,unknown>}
  finally{await file.close()}
 }
 /** Every current book carries contents.json; it is read only on request. */
 async contents(directory:string,m:PaperManifest):Promise<PaperContents>{
  return paperPhase('paper.contents',async()=>{
   try{return paperContents(await this.json(directory+'/contents.json',maxContentsBytes),m,!!m.scope.steamId)}
   catch(error){if(error instanceof HttpError)throw error;unavailable()}
  });
 }
 private directory(scope:TranscriptScope,variant:PaperVariant){
  if(scope.day||(!scope.steamId&&!scope.demoId))throw new HttpError(400,'Paper requires an actor or demo');
  if(scope.steamId){requireSteamId(scope.steamId);if(!scope.sides)throw new HttpError(400,'Actor paper requires sides')}
  if(scope.demoId&&(!scope.demoId.length||scope.demoId.length>200||scope.demoId.includes('\0')))throw new HttpError(400,'Invalid demo');
  if(scope.steamId)return `actors/${scope.steamId}/${scope.demoId?'demos/'+encodeURIComponent(scope.demoId)+'/':''}${variant}`;
  return `demos/${encodeURIComponent(scope.demoId!)}/${variant}`;
 }
 async manifest(publication:string,scope:TranscriptScope,variant:PaperVariant):Promise<{manifest:PaperManifest;directory:string}>{
  try{
   if(!hex.test(publication))unavailable();
   const generation=publication+'/'+this.layoutDigest;
   const directory=generation+'/'+this.directory(scope,variant);
   const binding=await this.json(generation+'/binding.json'),m=await this.json(directory+'/manifest.json');
   for(const key of ['publicationId','sourcePublicationId','sourceDigest','layoutDigest'] as const)
    if(typeof m[key]!=='string'||!hex.test(m[key] as string)||m[key]!==binding[key])unavailable();
   if(m.publicationId!==publication||m.layoutDigest!==this.layoutDigest||m.version!==1||m.variant!==variant||
    !m.scope||!sameScope(m.scope as TranscriptScope,scope)||!uint(m.totalPages)||m.totalPages<1||!uint(m.totalEntries)||
    !uint(m.pdfBytes,16*1024**3)||typeof m.policyRevision!=='string'||m.policyRevision.length>4096)unavailable();
   if(scope.demoId && !scope.steamId) {
    const cover=m.cover as DemoCover|undefined;
    if(!cover||(cover.map!==null&&typeof cover.map!=='string')||
     (cover.recordedAt!==null&&(typeof cover.recordedAt!=='string'||!Number.isFinite(Date.parse(cover.recordedAt))||
      !cover.dateField||!uint(cover.dateField.element)||!uint(cover.dateField.offset)||!cover.dateField.glyphs)))unavailable();
   }else if(m.cover!==undefined)unavailable();
   return {manifest:m as PaperManifest,directory};
  }catch(error){if(error instanceof HttpError)throw error;unavailable()}
 }
 async page(directory:string,m:PaperManifest,selection:{page?:number|'last';index?:number}){
  let page=selection.page==='last'?m.totalPages:selection.page??1;
  if(selection.index!==undefined){
   if(!uint(selection.index)||selection.index>=m.totalEntries)throw new HttpError(404,'Entry unavailable in this paper');
   const {file,size}=await this.file(directory+'/entry-pages.bin');
   try{if(size!==m.totalEntries*4)unavailable();const b=Buffer.alloc(4);if((await file.read(b,0,4,selection.index*4)).bytesRead!==4)unavailable();page=b.readUInt32LE(0)}finally{await file.close()}
   if(!page)throw new HttpError(404,'Entry has no rendered paper page');
  }
  if(!uint(page)||page<1||page>m.totalPages)throw new HttpError(404,'Paper page unavailable');
  const index=await this.file(directory+'/page-index.bin');let offset:number,length:number;
  try{
   if(index.size!==m.totalPages*24)unavailable();const b=Buffer.alloc(24);
   if((await index.file.read(b,0,24,(page-1)*24)).bytesRead!==24)unavailable();
   const pos=b.readBigUInt64LE(0);if(pos>BigInt(Number.MAX_SAFE_INTEGER))unavailable();
   offset=Number(pos);length=b.readUInt32LE(8);if(!length||length>maxPageBytes||b.readUInt32LE(20)!==0)unavailable();
  }finally{await index.file.close()}
  const pages=await this.file(directory+'/pages.bin');let bytes:Buffer;
  try{if(offset+length>pages.size)unavailable();bytes=Buffer.alloc(length);if((await pages.file.read(bytes,0,length,offset)).bytesRead!==length)unavailable()}
  finally{await pages.file.close()}
  return paperPhase('paper.page.decode',async()=>{
  let result:PaperPage;
  try{result=JSON.parse((await unzip(bytes,{maxOutputLength:maxPageBytes})).toString('utf8')) as PaperPage}catch{unavailable()}
  const refs=paperPageReferences(result,page,m.totalEntries,this.publicOrigin);
  if(selection.index!==undefined&&!result.elements.some(e=>e.kind==='text'&&e.part==='body'&&(e.entryIndex===selection.index||(Array.isArray(e.entryIndices)&&e.entryIndices.includes(selection.index)))))unavailable();
  return {page:result,indices:refs};
  });
 }
 /** Stream the canonical PDF with equal-width clock substitutions: the demo
  * cover date and every dated actor-sides map heading. Each original clock is
  * verified in place first, so a stale or moved field never serves. */
 async pdf(directory:string,m:PaperManifest,timeZone:string,headings?:PaperHeadingDates){
  const {file,size}=await this.file(directory+'/document.pdf');
  try {
   if(size!==m.pdfBytes||size<5)unavailable();
   const header=Buffer.alloc(5);
   if((await file.read(header,0,5,0)).bytesRead!==5||header.toString()!=='%PDF-')unavailable();
   const encoded=(glyphs:Record<string,string>,value:string)=>Buffer.from([...value].map(c=>{
    const code=glyphs[c];if(typeof code!=='string'||!/^[a-f0-9]{4}$/i.test(code))unavailable();return code;
   }).join(''),'ascii');
   const fields:{at:number;glyphs:Record<string,string>;canonical:string;local:string}[]=[];
   const cover=m.cover?.dateField;
   if(cover)fields.push({at:cover.offset,glyphs:cover.glyphs,canonical:demoPaperClock(m.cover!,'UTC').title,local:demoPaperClock(m.cover!,timeZone).title});
   for(const f of headings?.fields??[])fields.push({at:f.offset,glyphs:headings!.glyphs,...localClock(f.recordedAt,timeZone)});
   fields.sort((a,b)=>a.at-b.at);
   const patches:{at:number;bytes:Buffer}[]=[];let end=0;
   for(const f of fields){
    const canonical=encoded(f.glyphs,f.canonical),replacement=encoded(f.glyphs,f.local);
    if(!uint(f.at)||f.at<end||f.at+canonical.length>size||replacement.length!==canonical.length)unavailable();
    const original=Buffer.alloc(canonical.length);
    if((await file.read(original,0,original.length,f.at)).bytesRead!==original.length||!original.equals(canonical))unavailable();
    end=f.at+canonical.length;
    if(!canonical.equals(replacement))patches.push({at:f.at,bytes:replacement});
   }
   const source=file.createReadStream({start:0,autoClose:true});
   if(!patches.length)return source;
   const localized=Readable.from((async function*(){
    let offset=0,next=0;
    for await(const bytes of source){
     const chunk=bytes as Buffer,stop=offset+chunk.length;
     // Sorted, disjoint patches; one may straddle a chunk boundary.
     while(next<patches.length&&patches[next].at+patches[next].bytes.length<=offset)next++;
     for(let p=next;p<patches.length&&patches[p].at<stop;p++){
      const {at,bytes:replacement}=patches[p],from=Math.max(at,offset),to=Math.min(at+replacement.length,stop);
      if(from<to)replacement.copy(chunk,from-offset,from-at,to-at);
     }
     offset=stop;yield chunk;
    }
   })());
   localized.once('close',()=>source.destroy());return localized;
  }catch(error){await file.close();throw error}
 }
}
/** Validate all display commands before returning them. Entry references are
 * bounded independently from the hydration query batch size. */
export function paperPageReferences(page:PaperPage,number:number,total:number,publicOrigin:string):number[]{
 requirePublicOrigin(publicOrigin);
 if(!page||page.number!==number||!Array.isArray(page.elements)||page.elements.length>20000)unavailable();
 if(page.castAvatars!==undefined){
  const links=new Set(page.elements.filter(e=>e?.kind==='link').map(e=>e.url));
  if(!Array.isArray(page.castAvatars)||page.castAvatars.length>128||page.castAvatars.some(s=>
   !s||!/^\d{17}$/.test(s.steamId)||s.x!==108||!Number.isFinite(s.y)||s.y<0||s.y>792||
   ![11,20].includes(s.size)||!links.has(publicOrigin+'/#speaker/'+s.steamId)))unavailable();
 }
 const refs=new Set<number>();
 for(const e of page.elements){
  if(!e||!['text','image','link'].includes(String(e.kind)))unavailable();
  for(const field of ['x','y'])if(typeof e[field]!=='number'||!Number.isFinite(e[field]))unavailable();
  if(e.kind==='text'){
   if(typeof e.text!=='string'||!Array.isArray(e.words)||typeof e.fontSize!=='number'||!Number.isFinite(e.fontSize)||
    !['left','center','right'].includes(String(e.align))||!['top','alphabetic'].includes(String(e.baseline)))unavailable();
   if(e.recordedAt!==undefined&&(e.part!=='scene'||!instant(e.recordedAt)))unavailable();
   const indices=[...(e.entryIndex===null?[]:[e.entryIndex]),...(e.entryIndices===undefined?[]:Array.isArray(e.entryIndices)?e.entryIndices:unavailable())];
   for(const i of indices){if(!uint(i)||i>=total)unavailable();refs.add(i)}
   for(const w of e.words as Record<string,unknown>[]){if(!w||!uint(w.wordIndex)||!uint(w.start)||!uint(w.end)||w.end<w.start||w.end>e.text.length)unavailable()}
  }else{
   for(const field of ['width','height'])if(typeof e[field]!=='number'||!Number.isFinite(e[field])||(e[field] as number)<0)unavailable();
   if(e.kind==='image'&&(typeof e.data!=='string'||!/^data:image\/(?:png|jpeg);base64,[a-zA-Z0-9+/=]+$/.test(e.data)))unavailable();
   if(e.kind==='link'&&(typeof e.url!=='string'||!e.url.startsWith(publicOrigin+'/#speaker/')||
    !/^\d{17}$/.test(e.url.slice((publicOrigin+'/#speaker/').length))))unavailable();
  }
 }
 if(refs.size>maxReferences)unavailable();return [...refs].sort((a,b)=>a-b);
}

/** Protected current-model views provide dense actor ordinals and exact demo
 * ranges. Never OFFSET through the corpus or hydrate the complete collection. */
export class PgScreenplayPaperCatalog implements PaperCatalog {
 constructor(private pool:Pool){}
 async publication(snapshot:string,scope:TranscriptScope){
  const rows=(await this.pool.query('SELECT publication_id,build_scope FROM serve.screenplay_publications WHERE snapshot_id=$1',[snapshot])).rows;
  if(rows.length!==1)throw new HttpError(503,'Current screenplay publication is not ready');
  if(rows[0].build_scope.kind!=='snapshot'&&(rows[0].build_scope.kind!=='demo'||scope.demoId!==rows[0].build_scope.demoId))throw new HttpError(400,'Scope exceeds this screenplay publication');
  return String(rows[0].publication_id);
 }
 async totalEntries(publication:string,scope:TranscriptScope,variant:PaperVariant){
  if(!scope.steamId)throw new HttpError(400,'Actor paper requires an actor');
  requireSteamId(scope.steamId);
  const rows=(await this.pool.query('SELECT sides_count AS total FROM serve.screenplay_actors WHERE publication_id=$1 AND variant=$2 AND steam_id=$3 AND demo_id=$4',[publication,variant==='expanded'?1:0,scope.steamId,scope.demoId??''])).rows;
  const count=Number(rows[0]?.total??0);if(!uint(count))unavailable();return count;
 }
 private async keys(publication:string,scope:TranscriptScope,variant:PaperVariant,indices?:number[],clipId?:string){
  const args:unknown[]=[publication,variant==='expanded'?1:0];
  if(scope.steamId){
   requireSteamId(scope.steamId);args.push(scope.steamId);
   const rank=scope.demoId?'demo_actor_no':'actor_no';
   let where='';if(scope.demoId){args.push(scope.demoId);where=' AND m.demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$4)'}
   if(indices){args.push(indices.map(i=>i+1));where+=` AND m.${rank}=ANY($${args.length}::bigint[])`}
   if(clipId){args.push(clipId);where+=` AND m.entry_no=(SELECT e.entry_no FROM serve.screenplay_entries e WHERE e.publication_id=$1 AND e.variant=$2 AND e.entry_type='voice' AND e.entry_id=$${args.length})`}
   return (await this.pool.query(`SELECT m.entry_no,m.${rank} AS rank FROM serve.screenplay_members m WHERE m.publication_id=$1 AND m.variant=$2 AND m.steam_id_key=$3::bigint${where} ORDER BY m.${rank}`,args)).rows;
  }
  if(!scope.demoId)throw new HttpError(400,'Paper requires an actor or demo');
  args.push(scope.demoId);
  const range=(await this.pool.query('SELECT first_entry_no,last_entry_no FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$3',args)).rows[0];
  if(!range)return [];
  const first=BigInt(range.first_entry_no??0),last=BigInt(range.last_entry_no??-1);
  if(clipId){const rows=(await this.pool.query("SELECT entry_no FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2 AND demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$3) AND entry_type='voice' AND entry_id=$4",[...args,clipId])).rows;return rows.map(r=>({entry_no:r.entry_no,rank:String(BigInt(r.entry_no)-first+1n)}))}
  return indices!.flatMap(i=>{const n=first+BigInt(i);return n<=last?[{entry_no:String(n),rank:i+1}]:[]});
 }
 async locate(publication:string,scope:TranscriptScope,variant:PaperVariant,clipId:string){
  const rows=await this.keys(publication,scope,variant,undefined,clipId);if(rows.length>1)unavailable();
  return rows[0]?Number(rows[0].rank)-1:undefined;
 }
 /** Keep each selected actor batch in one statement/acquisition. Size only
  * metadata first; the gated second payload lookup transfers nothing over the
  * remaining budget. Materialization never collects a whole actor or book. */
 private async actorBatch(publication:string,scope:TranscriptScope,variant:PaperVariant,indices:number[],remaining:number){
  requireSteamId(scope.steamId!);
  const args:unknown[]=[publication,variant==='expanded'?1:0,scope.steamId,indices.map(i=>i+1),remaining,indices.length];
  const rank=scope.demoId?'demo_actor_no':'actor_no';
  const demo=scope.demoId?(args.push(scope.demoId),' AND m.demo_key=(SELECT demo_key FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=$2 AND demo_id=$7)'):'';
  const rows=(await this.pool.query(`WITH selected AS MATERIALIZED (
    SELECT m.entry_no,m.${rank} AS rank FROM serve.screenplay_members m
    WHERE m.publication_id=$1 AND m.variant=$2 AND m.steam_id_key=$3::bigint
      AND m.${rank}=ANY($4::bigint[])${demo}
   ), sizes AS MATERIALIZED (
    SELECT s.entry_no,s.rank,octet_length(e.payload::text) AS bytes FROM selected s CROSS JOIN LATERAL
     (SELECT payload FROM serve.screenplay_entries e WHERE e.publication_id=$1 AND e.variant=$2 AND e.entry_no=s.entry_no OFFSET 0) e
   ), budget AS MATERIALIZED (SELECT count(*)::int AS count,coalesce(sum(bytes),0)::text AS bytes FROM sizes)
   SELECT b.count,b.bytes,p.rank,p.payload FROM budget b LEFT JOIN LATERAL (
    SELECT s.rank,e.payload FROM sizes s CROSS JOIN LATERAL
     (SELECT payload FROM serve.screenplay_entries e WHERE e.publication_id=$1 AND e.variant=$2 AND e.entry_no=s.entry_no OFFSET 0) e
    WHERE b.count=$6::int AND b.bytes::bigint<=$5::bigint ORDER BY s.rank OFFSET 0
   ) p ON true ORDER BY p.rank`,args)).rows;
  const size=Number(rows[0]?.bytes);
  if(Number(rows[0]?.count)!==indices.length)throw new HttpError(409,'Paper entry unavailable');
  if(!Number.isSafeInteger(size)||size<0||size>remaining)throw new HttpError(413,'Paper page exceeds hydration budget');
  if(rows.length!==indices.length||rows.some(r=>r.rank==null||!r.payload))throw new HttpError(409,'Paper entry unavailable');
  return {size,entries:rows.map(r=>({index:Number(r.rank)-1,entry:r.payload as Entry}))};
 }
 async entries(publication:string,scope:TranscriptScope,variant:PaperVariant,indices:number[],maxBytes=8*1024*1024){
  if(!uint(maxBytes,8*1024*1024))throw new HttpError(400,'Invalid paper hydration budget');
  if(indices.length>maxReferences||indices.some(i=>!uint(i)))throw new HttpError(400,'Invalid paper references');
  const output:{index:number;entry:Entry}[]=[];let payloadBytes=0;
  for(let start=0;start<indices.length;start+=250){
   const batch=indices.slice(start,start+250);
   if(scope.steamId){
    const result=await this.actorBatch(publication,scope,variant,batch,maxBytes-payloadBytes);payloadBytes+=result.size;
    for(const item of result.entries){if(item.entry.type==='voice')item.entry.role=item.entry.line.steam_id===scope.steamId?'own':'cue';output.push(item)}
    continue;
   }
   const keys=await this.keys(publication,scope,variant,batch);
   if(keys.length!==batch.length)throw new HttpError(409,'Paper entries changed; reload the page');
   const params=[publication,variant==='expanded'?1:0,keys.map(k=>k.entry_no)];
   // Check decompressed JSON size in PostgreSQL before transferring payloads.
   // Counting references alone cannot bound memory for very long dialogue.
   const budget=(await this.pool.query('SELECT count(*)::int AS count,coalesce(sum(octet_length(payload::text)),0)::text AS bytes FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2 AND entry_no=ANY($3::bigint[])',params)).rows[0];
   if(Number(budget?.count)!==batch.length)throw new HttpError(409,'Paper entry unavailable');
   const size=Number(budget.bytes);if(!Number.isSafeInteger(size)||size<0||size>maxBytes-payloadBytes)throw new HttpError(413,'Paper page exceeds hydration budget');
   payloadBytes+=size;
   const rows=(await this.pool.query('SELECT entry_no,payload FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=$2 AND entry_no=ANY($3::bigint[])',params)).rows;
   const payloads=new Map(rows.map(r=>[String(r.entry_no),r.payload as Entry]));
   for(const k of keys){const entry=payloads.get(String(k.entry_no));if(!entry)throw new HttpError(409,'Paper entry unavailable');if(scope.steamId&&entry.type==='voice')entry.role=entry.line.steam_id===scope.steamId?'own':'cue';output.push({index:Number(k.rank)-1,entry})}
  }
  return output.sort((a,b)=>a.index-b.index);
 }
}

export function registerScreenplayPaperRoutes(app:FastifyInstance,files:ScreenplayPaperFiles,catalog:PaperCatalog,access:{
 binding:(query:Record<string,unknown>)=>Promise<PaperBinding>;verify:(binding:PaperBinding)=>Promise<unknown>;
 sign:(binding:PaperBinding)=>string;project:(entry:Entry,binding:PaperBinding,token:string)=>unknown;
}){
 const properties={adjacent:{type:'string',enum:['1']},contents:{type:'string',enum:['1']},timeZone:{type:'string',minLength:1,maxLength:100},token:{type:'string',minLength:1,maxLength:4096},steamId:{type:'string',pattern:'^[0-9]{17}$'},demoId:{type:'string',minLength:1,maxLength:200},variant:{type:'string',enum:['expanded','compact'],default:'expanded'},page:{type:'string',pattern:'^(last|[1-9][0-9]{0,8})$'},entry_index:{type:'integer',minimum:0,maximum:0xfffffffe},clip_id:{type:'string',minLength:1,maxLength:200}};
 for(const pdf of [false,true])app.get(pdf?'/api/screenplay/paper.pdf':'/api/screenplay/paper',{schema:{querystring:{type:'object',additionalProperties:false,properties}}},async(req,reply)=>paperRequest(async()=>{
  const q=req.query as {adjacent?:'1';contents?:'1';timeZone?:string;token?:string;steamId?:string;demoId?:string;variant:PaperVariant;page?:string;entry_index?:number;clip_id?:string};
  if([q.page,q.entry_index,q.clip_id].filter(v=>v!==undefined).length>1)throw new HttpError(400,'Choose one paper locator');
  if(pdf&&(q.adjacent!==undefined||q.contents!==undefined||q.page!==undefined||q.entry_index!==undefined||q.clip_id!==undefined))throw new HttpError(400,'PDF does not accept page locators');
  // One viewer zone dates the cover, actor-sides headings and the PDF.
  const timeZone=q.timeZone??'UTC';
  try{demoPaperClock({map:null,recordedAt:'1970-01-01T00:00:00Z'},timeZone)}
  catch{throw new HttpError(400,'Invalid viewer time zone')}
  const b=await paperPhase('paper.binding',()=>access.binding({...q,showEvents:q.variant==='expanded'?'1':'0'}));
  if(b.scope.day||(!b.scope.steamId&&!b.scope.demoId)||(b.scope.steamId&&!b.scope.sides)||b.showEvents!==(q.variant==='expanded'))throw new HttpError(400,'Paper scope does not match transcript');
  // Actor sides are prepared per session only; no all-sessions book exists.
  if(b.scope.steamId&&!b.scope.demoId)throw new HttpError(404,'Actor sides are available per session');
  const publication=await paperPhase('paper.publication',()=>catalog.publication(b.snapshot,b.scope));
  const check=()=>paperPhase('paper.final_verify',async()=>{await access.verify(b);if(await catalog.publication(b.snapshot,b.scope)!==publication)throw new HttpError(409,'Screenplay publication changed; reload the page')});
  reply.header('Cache-Control','no-store');
  // Some actors appear only in player events. Their compact membership is
  // authoritatively empty, so no generated artifact is required for that view.
  if(b.scope.steamId&&await paperPhase('paper.membership',()=>catalog.totalEntries(publication,b.scope,q.variant))===0){
   await check();
   if(pdf||q.clip_id!==undefined||q.entry_index!==undefined||(q.page!==undefined&&q.page!=='1'&&q.page!=='last'))throw new HttpError(404,'No entries in this paper');
   return {page:{number:1,elements:[]},totalPages:1,totalEntries:0,entries:[],publicationId:publication,policyRevision:b.epoch,
    token:access.sign(b),snapshot:b.snapshot,expires:b.expires,scope:b.scope,showEvents:b.showEvents,events_available:true,chats_available:true,
    ...(q.contents==='1'&&{contents:[]})};
  }
  const {manifest,directory}=await paperPhase('paper.manifest',()=>files.manifest(publication,b.scope,q.variant));
  const clock=manifest.cover?demoPaperClock(manifest.cover,timeZone):undefined;
  // Actor sides read their dated heading offsets; the full play has none.
  const contents=q.contents==='1'||(pdf&&b.scope.steamId)?await files.contents(directory,manifest):undefined;
  if(pdf){
   const stream=await paperPhase('paper.pdf.open',()=>files.pdf(directory,manifest,timeZone,contents?.headingDates));
   try{await check()}catch(error){stream.destroy();throw error}
   reply.type('application/pdf').header('Vary','Accept-Encoding')
    .header('Content-Disposition',`attachment; filename="${clock?.filename??'screenplay.pdf'}"`);
   if(manifest.pdfBytes>=minCompressedPdfBytes&&acceptsGzip(req.headers['accept-encoding'])){
    // Start the source only when Fastify consumes the response, after its
    // asynchronous onSend checks. This also propagates early source errors.
    const compressed=Readable.from((async function*(){
     const gzip=createGzip({level:1});pipeline(stream,gzip,()=>{});
     try{for await(const chunk of gzip)yield chunk}
     finally{stream.destroy();gzip.destroy()}
    })());
    reply.header('Content-Encoding','gzip');
    reply.raw.once('close',()=>{stream.destroy();compressed.destroy()});
    return reply.send(compressed);
   }
   return reply.header('Content-Length',manifest.pdfBytes).send(stream);
  }
  let index=q.entry_index;
  if(q.clip_id){index=await catalog.locate(publication,b.scope,q.variant,q.clip_id);if(index===undefined)throw new HttpError(404,'Clip unavailable in this paper')}
  const result=await paperPhase('paper.page',()=>files.page(directory,manifest,{page:q.page==='last'?'last':q.page?Number(q.page):undefined,index}));
  if(result.page.number===1&&manifest.cover?.dateField&&clock){
   const title=result.page.elements[manifest.cover.dateField.element];
   if(title?.kind!=='text'||title.part!=='front'||title.text!==demoPaperClock(manifest.cover,'UTC').title)unavailable();
   title.text=clock.title;
  }
  localizePaperPage(result.page,timeZone);
  const token=access.sign(b),sourceEntries=await paperPhase('paper.hydration',()=>catalog.entries(publication,b.scope,q.variant,result.indices)),entries=paperPhase('paper.projection',()=>sourceEntries.map(({index,entry})=>({index,entry:access.project(entry,b,token)})));
  const response={page:result.page,totalPages:manifest.totalPages,totalEntries:manifest.totalEntries,entries,publicationId:publication,policyRevision:b.epoch,token,snapshot:b.snapshot,expires:b.expires,scope:b.scope,showEvents:b.showEvents,events_available:true,chats_available:true,
   ...(contents&&{contents:contents.items})};
  let body=JSON.stringify(response);
  if(Buffer.byteLength(body)>8*1024*1024)throw new HttpError(413,'Paper page exceeds response budget');
  // A cover or events-only opening sheet remains the visible destination. Offer
  // at most its adjacent sheet, never a traversal or a larger response budget.
  // The client must revalidate current authority/publication before exposing it.
  if(q.adjacent==='1'&&b.scope.steamId&&q.clip_id===undefined&&q.entry_index===undefined&&
    (q.page===undefined||q.page==='1')&&result.page.number===1&&manifest.totalPages>1&&
    !sourceEntries.some(item=>item.entry.type==='voice')){
   const limit=256*1024;
   try{
    const next=await paperPhase('paper.page',()=>files.page(directory,manifest,{page:2}));
    localizePaperPage(next.page,timeZone);
    if(next.indices.length<=250&&Buffer.byteLength(JSON.stringify(next.page))<=limit){
     const nextEntries=(await paperPhase('paper.hydration',()=>catalog.entries(publication,b.scope,q.variant,next.indices,limit))).map(({index,entry})=>({index,entry:access.project(entry,b,token)}));
     const adjacent={page:next.page,entries:nextEntries};
     if(Buffer.byteLength(JSON.stringify(adjacent))<=limit){
      const candidate=JSON.stringify({...response,adjacent});
      if(Buffer.byteLength(candidate)<=8*1024*1024)body=candidate;
     }
    }
   }catch(error){if(!(error instanceof HttpError&&error.statusCode===413))throw error}
  }
  await check();return reply.type('application/json').send(body);
 }));
}
