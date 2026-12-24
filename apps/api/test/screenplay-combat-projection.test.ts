import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';

const event={event_id:'b'.repeat(64),demo_id:'demo',source_ordinal:1,kind:'player_death',demo_time_ms:50,
  actor_steam_id:null,actor_handle:null,actor_identity_status:null,target_steam_id:null,target_handle:null,target_identity_status:null,participants:[]};

test('combat facts are bounded to visible page keys for full and compact output',async()=>{
  for (const compact of [false,true]) {
    let params:unknown[]=[];
    const pool={query:async(sql:string,values:unknown[]=[])=>{
      if(sql.includes('has_table_privilege')) return {rows:[{present:false}]};
      if(sql.includes('entries AS')) return {rows:[{session:'s',demo:'demo',time:50,ordinal:1,type:'event',id:event.event_id}]};
      if(sql.includes('SELECT event_id,demo_id,source_ordinal,kind')) return {rows:[structuredClone(event)]};
      if(sql.includes('serve.gameplay_weapon_details')) {
        assert.match(sql,/demo_id=ANY\(\$2::text\[\]\)/);
        assert.match(sql,/\(demo_id,event_id\) IN/);
        assert.deepEqual(values,['12',['demo'],[event.event_id]]);
        return {rows:[{demo_id:'demo',event_id:event.event_id,weapon_log_classname:'awper_hand',weapon_icon:'sniperrifle',weapon_def_index:851}]};
      }
      if(sql.includes('serve.gameplay_kill_details')) { assert.match(sql,/demo_id=ANY\(\$2::text\[\]\)/);assert.match(sql,/\(demo_id,event_id\) IN/); params=values;return {rows:[{demo_id:'demo',event_id:event.event_id,kill_detail:'backstab',death_flags_known:true}]}; }
      return {rows:[]};
    }};
    const result=await new PgScreenplayCatalog(pool as any,pool.query).entries('12',{demoId:'demo'},undefined,false,1,false,true,compact);
    assert.equal((result[0] as any).event.weapon_log_classname,'awper_hand');
    assert.equal((result[0] as any).event.weapon_icon,'sniperrifle');
    assert.equal((result[0] as any).event.weapon_def_index,851);
    assert.equal((result[0] as any).event.kill_detail,'backstab');
    assert.equal((result[0] as any).event.death_flags_known,true);
    assert.deepEqual(params,['12',['demo'],[event.event_id]]);
  }
});

test('legacy missing combat view is tolerated but unexpected errors propagate',async()=>{
  for(const code of ['42P01','42501','XX000']) {
    const pool={query:async(sql:string)=>{
      if(sql.includes('has_table_privilege')) return {rows:[{present:false}]};
      if(sql.includes('entries AS')) return {rows:[{session:'s',demo:'demo',time:50,ordinal:1,type:'event',id:event.event_id}]};
      if(sql.includes('SELECT event_id,demo_id,source_ordinal,kind')) return {rows:[structuredClone(event)]};
      if(sql.includes('serve.gameplay_kill_details')) throw Object.assign(new Error('gameplay_kill_details unavailable'),{code});
      return {rows:[]};
    }};
    const request=()=>new PgScreenplayCatalog(pool as any,pool.query).entries('12',{demoId:'demo'},undefined,false,1);
    if(code==='XX000') await assert.rejects(request,{code});
    else assert.equal((await request()).length,1);
  }
});

test('native action rounds require exactly one complete interval, even across overlaps',async()=>{
  const source={event_id:'a'.repeat(64),demo_id:'demo',source_ordinal:1,native_name:'player_hurt',demo_tick:1,demo_time_ms:50,
    time_basis:'server_info_interval_per_tick',recorded_at:null,recorded_at_basis:null,
    participants:[{role:'attacker',steam_id:'76561198000000000',handle:null},{role:'victim',steam_id:'76561198000000001',handle:null}]};
  const complete={demo_id:'demo',round_number:2,start_ms:'10',end_ms:'100',is_complete:true,start_kind:'round_start'};
  for(const [intervals,expected] of [
    [[complete],2],
    [[complete,{...complete,round_number:1,is_complete:false}],undefined],
    [[{...complete,is_complete:false}],undefined],
    [[{...complete,start_ms:'50',end_ms:'100'}],2],
    [[{...complete,start_ms:'0',end_ms:'50'}],undefined],
  ] as [any[],number|undefined][]) {
    const pool={query:async(sql:string)=>{
      if(sql.includes('has_table_privilege')) return {rows:[{present:sql.includes('player_events')}]};
      if(sql.includes('entries AS')) return {rows:[{session:'s',demo:'demo',time:50,ordinal:1,type:'player_event',id:source.event_id}]};
      if(sql.includes('WITH ORDINALITY')) return {rows:[structuredClone(source)]};
      if(sql.includes('serve.session_round_intervals')) return {rows:intervals};
      return {rows:[]};
    }};
    const result=await new PgScreenplayCatalog(pool as any,pool.query).entries('12',{demoId:'demo'},undefined,false,1);
    const action=(result[0] as any).event;
    assert.equal(action.round_number,expected);
    if(expected) assert.equal(action.round_time_basis,'round_intervals.round_start');
  }
});
