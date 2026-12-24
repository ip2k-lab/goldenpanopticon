import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publicEvent} from '../src/screenplay.js';
import type {GameplayEvent} from '../src/screenplay-catalog.js';
const fixture=():GameplayEvent=>({event_id:'a'.repeat(64)+'_'+'b'.repeat(64),demo_id:'c'.repeat(64),source_ordinal:1,kind:'condition_blast_jump',demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',round_number:null,round_time_ms:null,round_time_basis:null,recorded_at:null,recorded_at_basis:null,map:'cp_synthetic',actor_steam_id:'76561197960265729',actor_handle:null,actor_identity_status:'corroborated',target_steam_id:null,target_handle:null,target_identity_status:null,team:null,player_class:null,actor_context_basis:null,x:null,y:null,z:null,callout:null,callout_basis:null,actor_is_world:false,participants:[],environment_value:null,environment_basis:null,environment_confidence:null,headshot:null,target_status:null,object_type:null,location_basis:null,location_xy_tick:null,location_z_tick:null});
test('condition serving DTO drops private source proof and invented metadata',()=>{
 for(const kind of ['condition_blast_jump','condition_invulnerable','condition_critical_boost']){
  const input={...fixture(),kind,evidence:{private:'must not serve'},condition_sources:{entity_index:1},provider:'unreviewed'};
  const out=publicEvent(input,true);assert.equal(out.kind,kind);assert.ok(!('evidence'in out));assert.ok(!('condition_sources'in out));assert.ok(!('provider'in out));assert.equal(out.map_context,null);
 }
});
test('injected unverified condition rows cannot become screenplay assertions',()=>{
 for(const change of [{actor_steam_id:null},{actor_identity_status:'userinfo_only'},{actor_is_world:true},{actor_handle:'  '},{target_steam_id:'76561197960265730'},{participants:[{role:'healer',steam_id:'76561197960265730',identity_status:'corroborated',handle:null}]},{player_class:'soldier'},{environment_value:'EXT'},{source_ordinal:0},{demo_tick:NaN},{demo_time_ms:Infinity}])assert.throws(()=>publicEvent({...fixture(),...change}as GameplayEvent,false));
});

test('the serving view can supply the subject name for this recording', () => {
  const row = { ...fixture(), actor_handle: 'Synthetic Medic' };
  assert.equal(publicEvent(row, false).actor_handle, 'Synthetic Medic');
});
import {PgScreenplayCatalog} from '../src/screenplay-catalog.js';
import type {Pool} from 'pg';
test('schema2 native-order keys are bounded, integer-safe and shared with the native lane',async()=>{
 let sql='';let parameters:unknown[]=[];
 const pool={query:async(q:string,p:unknown[])=>{
  if(q.includes('AS installed'))return {rows:[{installed:true,readable:true}]};
  if(q.includes('has_table_privilege'))return {rows:[{present:true}]};
  sql=q;parameters=p;return {rows:[{session:'2026',demo:'synthetic',time:'1500',ordinal:'1048577',type:'event',id:'synthetic'}]};
 }};
 const catalog=new PgScreenplayCatalog(pool as unknown as Pool);
 assert.equal(await catalog.exists('11',{demoId:'synthetic'}, {session:'2026',demo:'synthetic',time:1500,ordinal:1048577,type:'event',id:'synthetic'},false),true);
 assert.ok(sql.includes('condition_order AS MATERIALIZED'));assert.ok(sql.includes('condition_demos'));
 assert.ok(sql.includes('coalesce(o.order_numerator,e.source_ordinal::bigint)'));assert.ok(sql.includes('*1048576'));
 assert.ok(sql.includes('::bigint'));assert.ok(parameters.includes(1048577));
 assert.ok(!sql.includes('catalog.gameplay_event_order'));assert.ok(!sql.includes('ORDER BY'),'existence remains key-only');
});
test('condition ordering grant loss fails closed instead of switching cursor ordering',async()=>{
 const missing={query:async(q:string)=>({rows:[q.includes('AS installed')?{installed:true,readable:false}:{present:true}]})};
 await assert.rejects(new PgScreenplayCatalog(missing as unknown as Pool).exists('11',{}, {session:'x',demo:'x',time:1,ordinal:1,type:'event',id:'x'},false),/ordering SELECT permission/);
 const racing={query:async(q:string)=>{
  if(q.includes('AS installed'))return {rows:[{installed:true,readable:true}]};
  if(q.includes('has_table_privilege'))return {rows:[{present:true}]};
  throw Object.assign(Error('serve.gameplay_event_order removed'),{code:'42P01'});
 }};
 await assert.rejects(new PgScreenplayCatalog(racing as unknown as Pool).exists('11',{}, {session:'x',demo:'x',time:1,ordinal:1,type:'event',id:'x'},false),/ordering changed/);
});
