import {test} from 'node:test';
import assert from 'node:assert/strict';
import {optionalHydrationQuery} from '../src/screenplay-read-model-build.js';

test('unreadable optional hydration never aborts the shared source transaction',async()=>{
 const executed:string[]=[];
 const query=await optionalHydrationQuery({query:async(sql,values)=>{
  if(sql.startsWith('SELECT name,'))return {rows:(values![0] as string[]).map(name=>({name,readable:name.endsWith('gameplay_weapon_details')}))};
  executed.push(sql);
  if(sql.includes('session_round_intervals')||sql.includes('gameplay_kill_details'))throw Object.assign(new Error('transaction aborted'),{code:'42501'});
  return {rows:[{ok:true}]};
 }});
 for(const relation of ['session_round_intervals','gameplay_kill_details'])assert.deepEqual(await query(`SELECT demo_id FROM serve.${relation}\n WHERE snapshot_id=$1`,['1']),{rows:[]});
 assert.deepEqual(await query('SELECT demo_id FROM serve.gameplay_weapon_details\n WHERE snapshot_id=$1',['1']),{rows:[{ok:true}]});
 assert.deepEqual(await query('SELECT epoch FROM serve.policy',[]),{rows:[{ok:true}]});
 assert.equal(executed.length,2);
});

test('a permission loss after the successful optional preflight refuses the build',async()=>{
 const query=await optionalHydrationQuery({query:async(sql,values)=>{
  if(sql.startsWith('SELECT name,'))return {rows:(values![0] as string[]).map(name=>({name,readable:true}))};
  throw Object.assign(new Error('permission revoked'),{code:'42501'});
 }});
 await assert.rejects(query('SELECT demo_id FROM serve.session_round_intervals\n WHERE snapshot_id=$1',['1']),{code:'42501'});
});
