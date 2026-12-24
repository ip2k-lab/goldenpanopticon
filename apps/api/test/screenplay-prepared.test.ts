import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {inspectPreparedRows,preparedLines,PREPARED_ROW_LENGTHS} from '../src/screenplay-prepared.js';
/** Top-level argument count of the jsonb_build_array(...) in one manifest query. */
function arity(sql:string){
 const start=sql.indexOf('jsonb_build_array(')+'jsonb_build_array('.length;assert.ok(start>17);
 let depth=0,count=1;
 for(let i=start;;i++){const c=sql[i];if(c==='(')depth++;else if(c===')'){if(!depth)return count;depth--}else if(c===','&&!depth)count++;}
}
const h='a'.repeat(64),revision='b'.repeat(40);
function sample(){return [
 ['screenplay-v1','header',h,123,h,h,h,revision,{kind:'snapshot'},1,h,1,1],
 ['entry',0,1,9,'2026-11-17','demo-synthetic',1,0,'voice','clip-synthetic',null,{type:'voice',line:{transcript:'Héllo',recorded_at:null}}],
 ['member',0,'76561198000000001',1,'demo-synthetic',false,['own'],1,1,1,1],
 ['actor',0,'76561198000000001','',1,1],
 ['actor',0,'76561198000000001','demo-synthetic',1,1],
 ['demo',0,'demo-synthetic',1,1,1,1,h,'truncated',0,null,[],null,'synthetic',1,{},1],
 ['demo',1,'demo-synthetic',null,null,0,1,h,'truncated',0,null,[],null,'synthetic',1,{},null],
 ];}
const lines=(rows:unknown[][])=>rows.map(r=>JSON.stringify(r));
async function* asLines(rows:unknown[][]){yield* lines(rows)}
async function* chunks(bytes:Buffer){for(let n=0;n<bytes.length;n+=3)yield bytes.subarray(n,n+3)}
test('prepared transport preserves split UTF-8 bytes and hashes the exact stream, including LF',async()=>{
 const rows=sample(),body=lines(rows),raw=Buffer.from(body.join('\n')+'\n');
 const result=await inspectPreparedRows(preparedLines(chunks(raw)));
 assert.equal(result.bytes,raw.length);assert.equal(result.rows,rows.length);
 assert.equal(result.sha256,createHash('sha256').update(raw).digest('hex'));
 assert.equal(result.body_sha256,createHash('sha256').update(body.slice(1).join('\n')+'\n').digest('hex'));
 assert.equal(result.entries,1);assert.equal(result.members,1);
});
test('missing final newline, invalid UTF-8 and a record over 2MiB refuse',async()=>{
 for(const bytes of [Buffer.from(lines(sample()).join('\n')),Buffer.from([0xff,10]),Buffer.from('x'.repeat(2*1024*1024+1))]){
  await assert.rejects(inspectPreparedRows(preparedLines(chunks(bytes))));
 }
});
test('repeated header and out of order sections refuse instead of accepting a partial publication',async()=>{
 const rows=sample();await assert.rejects(inspectPreparedRows(asLines([rows[0],rows[0],...rows.slice(1)])));
 await assert.rejects(inspectPreparedRows(asLines([rows[0],rows[2],rows[1],...rows.slice(3)])));
});
test('unsafe numeric values, wrong source finality and inconsistent counts refuse',async()=>{
 for(const change of [(r:unknown[][])=>r[1][2]=9007199254740992,(r:unknown[][])=>r[5][8]='unavailable',(r:unknown[][])=>r[5][9]=-1,(r:unknown[][])=>r[0][12]=2]){
  const rows=sample();change(rows);await assert.rejects(inspectPreparedRows(asLines(rows)));
 }
});
test('a proof-scope parent cannot be promoted to full prepared output',async()=>{
 const rows=sample();rows[0][8]={kind:'demo',demoId:'demo-synthetic'};await assert.rejects(inspectPreparedRows(asLines(rows)));
});
test('TS prepared reader arity matches the manifest SQL column lists',()=>{
 const manifest=readFileSync(new URL('../../../db/screenplay_manifest.sql',import.meta.url),'utf8');
 const queries=Object.fromEntries([...manifest.matchAll(/^-- query: ([a-z]+)\n(.*)$/gm)].map(m=>[m[1],m[2]]));
 assert.equal(arity(queries.header),13);
 const kinds={entries:'entry',members:'member',actors:'actor',demos:'demo'} as const;
 for(const [query,kind] of Object.entries(kinds))assert.equal(PREPARED_ROW_LENGTHS[kind],arity(queries[query]),kind);
 // tools/paper/test_offline_index.py ties the offline paper index to the same SQL;
 // the API image ships db/ but not tools/paper.
});
test('average players must be null or a whole number within the roster',async()=>{
 for(const value of [-1,2,1.5,'1']){const rows=sample();rows[5][16]=value;await assert.rejects(inspectPreparedRows(asLines(rows)),String(value));}
 const rows=sample();rows[5].pop();await assert.rejects(inspectPreparedRows(asLines(rows)),'a 16-value demo row refuses');
});
