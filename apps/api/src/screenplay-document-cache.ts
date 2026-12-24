import {LRUCache} from 'lru-cache';
import {HttpError} from './catalog.js';

export type DocumentBytes = {plain:Buffer;gzip:Buffer};
type Fill = (signal:AbortSignal)=>Promise<DocumentBytes>;

/** Reuse bytes, never authority. Callers check live grants and the protected
 * publication on every request, including hits, and again before transmission. */
export class ScreenplayDocumentCache {
 private cache:LRUCache<string,DocumentBytes,{fill:Fill}>;
 constructor(maxBytes=cacheBudget()){
  this.cache=new LRUCache({max:64,maxSize:maxBytes,allowStale:false,
   sizeCalculation:value=>value.plain.byteLength+value.gzip.byteLength,
   fetchMethod:async(_key,_old,{signal,context})=>{
    // Individual disconnects stop their wait, not another client's shared fill.
    // Eviction/shutdown or the finite fill deadline still cancel database work.
    return context.fill(AbortSignal.any([signal,AbortSignal.timeout(30000)]));
   }});
 }
 get retainedBytes(){return this.cache.calculatedSize;}
 clear(){this.cache.clear();}
 async get(key:string,expires:number,fill:Fill,signal?:AbortSignal):Promise<DocumentBytes>{
  if(expires<=Date.now())throw new HttpError(410,'Transcript expired; reload the page');
  signal?.throwIfAborted();
  const pending=this.cache.fetch(key,{ttl:Math.min(300000,expires-Date.now()),context:{fill}}).then(value=>{
   if(!value)throw new HttpError(503,'Screenplay document collection interrupted');
   return value;
  });
  if(!signal)return pending;
  return new Promise((resolve,reject)=>{
   const abort=()=>reject(signal.reason);
   signal.addEventListener('abort',abort,{once:true});
   pending.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
   if(signal.aborted)abort();
  });
 }
}
function cacheBudget(){
 const mib=Number(process.env.SCREENPLAY_DOCUMENT_CACHE_MIB??64);
 if(!Number.isInteger(mib)||mib<1||mib>256)throw new Error('SCREENPLAY_DOCUMENT_CACHE_MIB must be an integer from1 to256');
 return mib*1024*1024;
}
/** Anonymous tickets are identical within an issuance window. This shortens
 * their existing one-hour lifetime by at most five minutes; it never extends it. */
export function screenplayTicketExpiry(now:number,snapshotExpiry?:string){
 return new Date(Math.min(Math.floor(now/300000)*300000+3600000,
  snapshotExpiry?Date.parse(snapshotExpiry):Infinity)).toISOString();
}
