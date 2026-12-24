import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {MODEL_MANIFEST_QUERIES,projectionManifest} from '../src/screenplay-read-model-manifest.js';

const records=['header','entry é','member','actor','demo'];
const digest=(lines:string[])=>createHash('sha256').update(lines.join('\n')+'\n').digest('hex');
function fixture(fetchError?:Error){
 const calls:string[]=[];let section=-1,pending=false;
 const db={async query(sql:string){
  calls.push(sql);
  if(sql.startsWith('DECLARE ')){section++;pending=true;}
  if(sql.startsWith('FETCH ')){
   if(fetchError)throw fetchError;
   if(pending){pending=false;return {rows:[{line:records[section]}]};}
  }
  return {rows:[]};
 }} as unknown as PoolClient;
 return {calls,db};
}
test('offline scan checks the body and full canonical bytes in one ordered pass',async()=>{
 const {calls,db}=fixture();
 assert.equal(await projectionManifest(db,'fixture',digest(records.slice(1))),digest(records));
 assert.deepEqual(calls.slice(0,2),["SET LOCAL statement_timeout = '5min'","SET LOCAL work_mem = '64MB'"]);
 assert.deepEqual(calls.filter(sql=>sql.startsWith('DECLARE')),MODEL_MANIFEST_QUERIES.map(sql=>'DECLARE screenplay_manifest NO SCROLL CURSOR FOR '+sql));
 assert.equal(calls.filter(sql=>sql.startsWith('CLOSE')).length,5);
 await assert.rejects(projectionManifest(fixture().db,'fixture',digest(records)),/body hash mismatch/);
});
test('failed manifest fetch preserves the original database error for rollback',async()=>{
 const failed=Object.assign(new Error('statement timeout'),{code:'57014'});
 const {calls,db}=fixture(failed);
 await assert.rejects(projectionManifest(db,'fixture'),error=>error===failed);
 assert.equal(calls.at(-1),'FETCH FORWARD 128 FROM screenplay_manifest');
});
