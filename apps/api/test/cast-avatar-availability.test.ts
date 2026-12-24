import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,utimes,symlink,open} from 'node:fs/promises';
import {join} from 'node:path';
import {castAvatarAvailability,PgProfileCatalog,registerProfiles} from '../src/profiles.js';
import Fastify from 'fastify';
import {tokens,HttpError} from '../src/catalog.js';
import {registerScreenplayRoutes} from '../src/screenplay.js';
import type {ScreenplayCatalog} from '../src/screenplay-catalog.js';
import type {TranscriptCatalog} from '../src/transcript-catalog.js';
const ids=Array.from({length:130},(_,i)=>String(76561198000000000n+BigInt(i)));
const jpeg=Buffer.from([255,216,255,0,255,217]);
test('authorized cast availability follows bounded serving checks without a persistent cache',async t=>{
 const root=await mkdtemp(new URL('./cast-avatar-',import.meta.url).pathname);t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(join(root,ids[0]+'.jpg'),jpeg);
 await writeFile(join(root,ids[1]+'.jpg'),'bad');
 await writeFile(join(root,ids[2]+'.jpg'),jpeg);await utimes(join(root,ids[2]+'.jpg'),new Date(0),new Date(0));
 await symlink(join(root,ids[0]+'.jpg'),join(root,ids[3]+'.jpg'));
 const hints=await castAvatarAvailability(root,[...ids,ids[0],'invalid']);
 assert.equal(Object.keys(hints).length,128);assert.equal(hints[ids[0]],true);
 for(const id of ids.slice(1,5))assert.equal(hints[id],false);
 assert.equal(hints[ids[128]],undefined);
 await writeFile(join(root,ids[0]+'.jpg'),'rotated invalid');await writeFile(join(root,ids[4]+'.jpg'),jpeg);
 const next=await castAvatarAvailability(root,ids.slice(0,5));assert.equal(next[ids[0]],false);assert.equal(next[ids[4]],true);
});
test('signed credits hint only authorized cast and retain final policy validation',async t=>{
 const root=await mkdtemp(new URL('./cast-credits-',import.meta.url).pathname);t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(join(root,ids[0]+'.jpg'),jpeg);await writeFile(join(root,ids[2]+'.jpg'),jpeg);
 let epoch='1',change=false,calls=0;
 const transcript={policy:async()=>epoch,snapshot:async()=>({snapshot_id:'12',expires_at:null})} as unknown as TranscriptCatalog;
 const catalog={credits:async()=>{calls++;if(change)epoch='2';return {map:null,recorded_at:null,cast:ids.slice(0,2).map(steam_id=>({steam_id,name:'Synthetic',classes:[]})),order_by:'name'};}} as unknown as ScreenplayCatalog;
 const app=Fastify();t.after(()=>app.close());app.setErrorHandler((e,_r,reply)=>reply.code(e instanceof HttpError?e.statusCode:400).send({error:'unavailable'}));
 const secret='synthetic-secret-more-than-thirty-two-characters';registerScreenplayRoutes(app,catalog,transcript,secret,root);
 const token=tokens(secret).sign({kind:'transcript',snapshot:'12',epoch:'1',expires:'2099-01-01T00:00:00Z',scope:{demoId:'demo'},filters:{demoId:'demo'}});
 const url='/api/screenplay/credits?token='+encodeURIComponent(token);
 assert.equal((await app.inject({url:'/api/screenplay/credits?token=invalid'})).statusCode,400);assert.equal(calls,0);
 const result=await app.inject({url});assert.equal(result.statusCode,200);assert.deepEqual(result.json().cast.map((p:any)=>p.avatar_available),[true,false]);assert.equal(result.json().cast.length,2);
 change=true;assert.equal((await app.inject({url})).statusCode,409);
});

test('portrait route preserves protected queries for missing and excluded assets; hints add none',async t=>{
 const root=await mkdtemp(new URL('./cast-query-',import.meta.url).pathname);t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(join(root,ids[0]+'.jpg'),jpeg);
 let queries=0,excluded=false;
 const pool={query:async(sql:string)=>{queries++;if(sql.includes('serve.screenplay_current_authority'))return {rows:[{dump_sha256:'a'.repeat(64),authority_sha256:'b'.repeat(64),content_authority_sha256:'c'.repeat(64),clip_content_revision:'0',observed_at:new Date(),fresh_until:new Date(Date.now()+60000)}]};if(sql.includes('serve.snapshots'))return {rows:[{snapshot_id:'12'}]};if(sql.includes('has_table_privilege'))return {rows:[{player_roster:true}]};return {rowCount:excluded?0:1,rows:[]};}};
 Object.assign(pool,{connect:async()=>({query:pool.query,release:()=>{}})});
 const app=Fastify();t.after(()=>app.close());app.setErrorHandler((e,_r,reply)=>reply.code(e instanceof HttpError?e.statusCode:400).send({error:'unavailable'}));registerProfiles(app,new PgProfileCatalog(pool as any),root);
 assert.equal((await app.inject({url:`/api/speakers/${ids[0]}/avatar`})).statusCode,200);assert.equal(queries,4);
 queries=0;assert.equal((await app.inject({url:`/api/speakers/${ids[1]}/avatar`})).statusCode,404);assert.equal(queries,4);
 queries=0;await castAvatarAvailability(root,ids.slice(0,48));assert.equal(queries,0);
 // Without speech: roster grant, publication grant probe (this stub grants no publication), then the live roster.
 excluded=true;assert.equal((await app.inject({url:`/api/speakers/${ids[0]}/avatar`})).statusCode,404);assert.equal(queries,6);
});

test('availability reads only five framing bytes per valid file, rejects truncation and mismatched content',async t=>{
 const root=await mkdtemp(new URL('./cast-bounded-',import.meta.url).pathname);t.after(()=>rm(root,{recursive:true,force:true}));
 const bytes=Buffer.alloc(131072);bytes.set([255,216,255]);bytes.set([255,217],bytes.length-2);
 for(const id of ids.slice(0,128))await writeFile(join(root,id+'.jpg'),bytes);
 const handle=await open(join(root,ids[0]+'.jpg'),'r');const prototype=Object.getPrototypeOf(handle);await handle.close();
 const originalRead=prototype.read;let requested=0,returned=0;
 t.mock.method(prototype,'read',async function(this: Awaited<ReturnType<typeof open>>, ...args:any[]){requested+=args[2];const result=await originalRead.apply(this,args);returned+=result.bytesRead;return result;});
 t.mock.method(prototype,'readFile',async()=>{throw Error('availability must never read the full JPEG')});
 let hints=await castAvatarAvailability(root,ids.slice(0,128));assert.equal(Object.values(hints).filter(Boolean).length,128);assert.equal(requested,640);assert.equal(returned,640,'128 files x5 bytes, regardless of file size');
 // A valid signature with a mismatched terminator is not available.
 bytes[bytes.length-1]=0;await writeFile(join(root,ids[0]+'.jpg'),bytes);assert.equal((await castAvatarAvailability(root,[ids[0]]))[ids[0]],false);
 // Truncation after the first positional read yields a short terminal read.
 // Replace file contents through a separate writer after the signature read.
 t.mock.restoreAll();const realRead=prototype.read;
 t.mock.method(prototype,'read',async function(this: Awaited<ReturnType<typeof open>>, ...args:any[]){const result=await realRead.apply(this,args);if(args[3]===0)await writeFile(join(root,ids[1]+'.jpg'),bytes.subarray(0,3));return result;});
 assert.equal((await castAvatarAvailability(root,[ids[1]]))[ids[1]],false);
});
