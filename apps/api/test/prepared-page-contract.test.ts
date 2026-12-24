import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildPreparedChunks,comparePreparedKeys,preparedPageBindingKey,readPreparedPage,type PreparedPageBinding,type PreparedRow} from '../src/prepared-page-contract.js';

const binding:PreparedPageBinding={dumpSha256:'a'.repeat(64),snapshot:'99',snapshotExpires:'2099-01-01T00:00:00.000Z',policyEpoch:'7',contentAuthority:'grant-v1',demoId:'demo',showEvents:true,projection:'full',sourceRevision:'format-v1'};
const rows:PreparedRow[]=Array.from({length:3882},(_,i)=>({key:{session:'session',demo:'demo',time:i,ordinal:i%4,type:i%2?'voice':'event',id:`id-${i}`},value:{type:i%2?'voice':'event',text:`synthetic ${i}`}}));
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('chunked keyset pages preserve all 3882 rows and reverse boundaries',async()=>{
 const built=buildPreparedChunks(binding,rows);assert.ok(built.chunks.length>1);
 let loaded=0;const load=async(i:number)=>{loaded++;return built.chunks[i];};
 for(const limit of [1,100,250]){
  const got:PreparedRow[]=[];let cursor:PreparedRow['key']|undefined;let page;
  do{page=await readPreparedPage(built.manifestJson,built.manifestSha256,binding,load,cursor,false,limit);
   assert.equal(page.entryOffset,got.length);got.push(...page.entries);cursor=page.entries.at(-1)?.key;
  }while(page.next);
  assert.equal(digest(got),digest(rows));assert.equal(page.totalEntries,rows.length);
  const before=await readPreparedPage(built.manifestJson,built.manifestSha256,binding,load,rows[220].key,true,limit);
  assert.deepEqual(before.entries,rows.slice(Math.max(0,220-limit),220));
  assert.equal(before.entryOffset,Math.max(0,220-limit));assert.equal(before.next,true);
 }
 loaded=0;await readPreparedPage(built.manifestJson,built.manifestSha256,binding,load,rows[500].key,false,100);
 assert.ok(loaded<=2,'a page loads only intersecting chunks');
 const empty=await readPreparedPage(built.manifestJson,built.manifestSha256,binding,load,rows.at(-1)!.key,false,100);
 assert.equal(empty.entryOffset,undefined);assert.deepEqual(empty.entries,[]);
});

test('oversized stored pages fail closed even when each chunk is valid',async()=>{
 const large=Array.from({length:10},(_,i)=>({...rows[i],value:{text:'x'.repeat(500_000)}}));
 const built=buildPreparedChunks(binding,large);
 assert.ok(built.chunks.length>1);
 await assert.rejects(readPreparedPage(built.manifestJson,built.manifestSha256,binding,async i=>built.chunks[i],undefined,false,10),/page byte budget/);
 const small=await readPreparedPage(built.manifestJson,built.manifestSha256,binding,async i=>built.chunks[i],undefined,false,2);
 assert.equal(small.entries.length,2);
});

test('chunk boundaries count UTF-8 bytes and serialize rows only once',()=>{
 const empty={...rows[0],value:{text:''}};
 const overhead=Buffer.byteLength(JSON.stringify(empty))+2;
 const size=1024*1024-overhead;
 const exact={...empty,value:{text:'é'.repeat(Math.floor(size/2))+(size%2?'x':'')}};
 const built=buildPreparedChunks(binding,[exact,rows[1]]);
 assert.equal(Buffer.byteLength(built.chunks[0]),1024*1024);
 assert.equal(built.chunks.length,2);
 assert.throws(()=>buildPreparedChunks(binding,[{...empty,value:{text:exact.value.text+'x'}}]),/row byte budget/);
 let encodes=0;
 const single={...rows[0],value:{toJSON(){encodes++;return {text:'word'};}}};
 buildPreparedChunks(binding,[single]);assert.equal(encodes,1);
 assert.throws(()=>buildPreparedChunks(binding,[{...rows[0],value:{toJSON(){return {audio_path:'private'};}}}]),/private path/);
 const injected={...rows[0],toJSON(){return {...rows[0],token:'private'};}};
 assert.throws(()=>buildPreparedChunks(binding,[injected]),/private path/);
});

test('manifest hash covers the exact transported bytes',async()=>{
 const built=buildPreparedChunks(binding,rows.slice(0,2));
 const reordered=JSON.stringify({chunks:built.manifest.chunks,total:built.manifest.total,binding:built.manifest.binding,format:1});
 assert.notEqual(reordered,built.manifestJson);
 await assert.rejects(readPreparedPage(reordered,built.manifestSha256,binding,async i=>built.chunks[i],undefined,false,100),/authority mismatch/);
 const injected=JSON.stringify([{...rows[0],token:'private'},rows[1]]);
 const manifest={...built.manifest,chunks:[{...built.manifest.chunks[0],bytes:Buffer.byteLength(injected),sha256:createHash('sha256').update(injected).digest('hex')}]};
 await assert.rejects(readPreparedPage(JSON.stringify(manifest),digest(manifest),binding,async()=>injected,undefined,false,100),/private path/);
});

test('replacement, policy, grant, view and source version never share a key',async()=>{
 const built=buildPreparedChunks(binding,rows.slice(0,5));
 for(const changed of [{dumpSha256:'b'.repeat(64)},{snapshot:'100'},{policyEpoch:'8'},{contentAuthority:'grant-v2'},
  {showEvents:false},{projection:'compact' as const},{sourceRevision:'v2'}]){
  const next={...binding,...changed};assert.notEqual(preparedPageBindingKey(next),preparedPageBindingKey(binding));
  await assert.rejects(readPreparedPage(built.manifestJson,built.manifestSha256,next,async i=>built.chunks[i],undefined,false,100));
 }
});

test('malformed, incomplete, expired, corrupt and capability-bearing artifacts fail closed',async()=>{
 const built=buildPreparedChunks(binding,rows.slice(0,101));
 assert.throws(()=>buildPreparedChunks(binding,[{...rows[0],value:{audio_url:'secret'}}]));
 assert.throws(()=>buildPreparedChunks(binding,[rows[1],rows[0]]));
 assert.throws(()=>buildPreparedChunks({...binding,dumpSha256:'bad'},[]));
 await assert.rejects(readPreparedPage(built.manifestJson,built.manifestSha256,{...binding,snapshotExpires:'2000-01-01T00:00:00Z'},async i=>built.chunks[i],undefined,false,100));
 await assert.rejects(readPreparedPage(built.manifestJson,built.manifestSha256,binding,async()=>'{bad}',undefined,false,100));
 const missing={...built.manifest,chunks:built.manifest.chunks.slice(0,1)};
 await assert.rejects(readPreparedPage(JSON.stringify(missing),digest(missing),binding,async i=>built.chunks[i],undefined,false,100));
 await assert.rejects(readPreparedPage(built.manifestJson,'0'.repeat(64),binding,async i=>built.chunks[i],undefined,false,100));
 assert.ok(comparePreparedKeys({...rows[0].key,id:'z'}, {...rows[0].key,id:'é'})<0,'UTF-8 C collation');
});
