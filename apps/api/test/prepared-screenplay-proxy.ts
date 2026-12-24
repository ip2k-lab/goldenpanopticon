/** Bounded private proof adapter, not registered in the application. */
import type {FastifyInstance} from 'fastify';
import {tokens} from '../src/catalog.js';
import {preparedVersionKey, PreparedScreenplayStore, type PreparedVersion} from '../src/prepared-screenplay-store.js';

type Entry = {type:string; line?:Record<string,unknown>; [key:string]:unknown};
type Artifact = {entries:Entry[]; events_available:boolean; chats_available:boolean};
const signerSecret='synthetic-private-cache-secret-at-least-32-characters';

/** Existing signed traversal provides all projection and policy checks. */
export async function prepareDemo(app: FastifyInstance, store: PreparedScreenplayStore,
  version: PreparedVersion, observe:()=>Promise<PreparedVersion>): Promise<boolean> {
  let url=`/api/screenplay?demoId=${encodeURIComponent(version.demoId)}&showEvents=1`;
  let token='', pages=0, bytes=0; const entries: Entry[]=[];
  let events_available=false, chats_available=false;
  do {
    if (++pages>10000) throw new Error('Too many pages');
    let response=await app.inject(url);
    if(response.statusCode===413 && url.includes('limit=250')) response=await app.inject(url.replace('limit=250','limit=100'));
    if(response.statusCode!==200) throw new Error(`Dynamic traversal failed: ${response.statusCode}`);
    const page=response.json();
    if(token && token!==page.token) throw new Error('Signed token changed');
    token=page.token;
    const bound=tokens(signerSecret).read<any>(token);
    if(bound.snapshot!==version.snapshot || bound.epoch!==version.epoch || bound.contentAuthority!==version.contentAuthority || bound.scope.demoId!==version.demoId)
      throw new Error('Dynamic binding differs from observed version');
    events_available=page.events_available;chats_available=page.chats_available;
    const clean=page.entries.map((e:Entry)=>{if(e.type!=='voice')return e;const {audio_url,...line}=e.line!;return {...e,line};});
    bytes+=Buffer.byteLength(JSON.stringify(clean)); if(bytes>8*1024*1024) throw new Error('Artifact too large');
    entries.push(...clean);
    url=page.next?`/api/screenplay?token=${encodeURIComponent(token)}&cursor=${encodeURIComponent(page.next)}&limit=250`:'';
  } while(url);
  if(preparedVersionKey(await observe())!==preparedVersionKey(version)) return false;
  return store.publish(version,{entries,events_available,chats_available} satisfies Artifact);
}

/** Project only after a fresh authority check; mint scoped media tickets on read. */
export async function readPrepared(store: PreparedScreenplayStore, v:PreparedVersion, showEvents:boolean, existingToken?:string) {
  const artifact=await store.readAuthorized(v) as Artifact|null;
  if(!artifact || !Array.isArray(artifact.entries)) return null;
  let prior:any;
  if(existingToken!==undefined) {
    try { prior=tokens(signerSecret).read<unknown>(existingToken); } catch { return null; }
    if(!prior || typeof prior!=='object' || Array.isArray(prior)) return null;
  }
  if(existingToken!==undefined && (prior.kind!=='transcript' || prior.snapshot!==v.snapshot || prior.epoch!==v.epoch || prior.contentAuthority!==v.contentAuthority
      || !prior.scope || prior.scope.demoId!==v.demoId || Object.keys(prior.scope).some(k=>k!=='demoId')
      || !prior.filters || prior.filters.demoId!==v.demoId || Object.keys(prior.filters).some(k=>k!=='demoId')
      || prior.showEvents!==showEvents || !Number.isFinite(Date.parse(prior.expires))
      || Date.parse(prior.expires)<=Date.now() || Date.parse(prior.expires)>Date.parse(v.snapshotExpires))) return null;
  const expires=prior?.expires ?? new Date(Math.min(Date.now()+3600000,Date.parse(v.snapshotExpires))).toISOString();
  const bound={kind:'transcript',snapshot:v.snapshot,expires,epoch:v.epoch,scope:{demoId:v.demoId},
    filters:{demoId:v.demoId},showEvents,contentAuthority:v.contentAuthority};
  const token=existingToken ?? tokens(signerSecret).sign(bound);
  const entries=artifact.entries.filter(e=>showEvents || e.type!=='event').map(e=>{
    if(e.type!=='voice')return e;
    const line=e.line!;
    return {...e,line:{...line,audio_url:`/api/clips/${encodeURIComponent(String(line.clip_id))}/audio?token=${encodeURIComponent(token)}`}};
  });
  const result={snapshot:v.snapshot,expires,scope:bound.scope,showEvents,token,previous:null,next:null,entry_offset:0,
    total_entries:entries.length,events_available:artifact.events_available,chats_available:artifact.chats_available,entries,
    lines:entries.flatMap(e=>e.type==='voice'?[e.line]:[]),events:entries.flatMap(e=>e.type==='event'?[e.event]:[])};
  return Buffer.byteLength(JSON.stringify(result)) <= 8*1024*1024 ? result : null;
}
