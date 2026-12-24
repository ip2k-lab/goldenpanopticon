import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';

const one = '76561198000000000', two = '76561198000000001';
const base = { session: '2026-01-01', demo: 'demo', time: 50, ordinal: 1 };
const native = { event_id: 'a'.repeat(64), demo_id: 'demo', source_ordinal: 1, native_name: 'player_hurt', demo_tick: 1, demo_time_ms: 50,
  time_basis: 'server_info_interval_per_tick', recorded_at: null, recorded_at_basis: null,
  participants: [{role:'attacker',steam_id:one,handle:null},{role:'victim',steam_id:two,handle:'Original'}] };
const gameplay = { event_id:'b'.repeat(64), demo_id:'demo', source_ordinal:2, kind:'condition_blast_jump', demo_time_ms:51,
  actor_steam_id:one,actor_handle:null,actor_identity_status:'corroborated',target_steam_id:two,target_handle:null,target_identity_status:'unverified',
  participants:[{role:'subject',steam_id:one,identity_status:'corroborated',handle:null}] };

test('bounded roster fills only missing corroborated handles in both action families', async () => {
  for (const compact of [false,true]) {
    let rosterParams: unknown[] = [];
    const pool = {query: async (sql:string, values:unknown[] = []) => {
      if (sql.includes('has_table_privilege')) return {rows:[{present:!sql.includes('player_chat') && !sql.includes('gameplay_map_context')}]};
      if (sql.includes('gameplay_event_order')) return {rows:[{installed:false,readable:false}]};
      if (sql.includes('entries AS')) return {rows:[{...base,type:'player_event',id:native.event_id},{...base,time:51,ordinal:2,type:'event',id:gameplay.event_id}]};
      if (sql.includes('WITH ORDINALITY')) return {rows:[structuredClone(native)]};
      if (sql.includes('SELECT event_id,demo_id,source_ordinal,kind')) return {rows:[structuredClone(gameplay)]};
      if (sql.includes('serve.session_roster')) {rosterParams=values; return {rows:[{demo_id:'demo',steam_id:one,first_seen_handle:'Roster One'}, {demo_id:'demo',steam_id:two,first_seen_handle:'Roster Two'}]};}
      return {rows:[]};
    }};
    const catalog = new PgScreenplayCatalog(pool as any, pool.query);
    const entries = await catalog.entries('12',{demoId:'demo'},undefined,false,2,false,true,compact);
    const actions = entries.map(e => e.type === 'event' ? e.event : null) as any[];
    assert.equal(actions[0].participants[0].handle,'Roster One');
    assert.equal(actions[0].participants[1].handle,'Original');
    assert.equal(actions[1].actor_handle,'Roster One');
    assert.equal(actions[1].target_handle,null);
    assert.equal(actions[1].participants[0].handle,'Roster One');
    assert.equal(rosterParams[0],'12');
    assert.deepEqual(rosterParams[1],['demo','demo']);
  }
});

test('missing roster keeps legacy actions, while unexpected roster errors propagate', async () => {
  for (const code of ['42P01','42501','XX000']) {
    const pool = {query: async (sql:string) => {
      if (sql.includes('has_table_privilege')) return {rows:[{present:sql.includes('player_events')}]};
      if (sql.includes('entries AS')) return {rows:[{...base,type:'player_event',id:native.event_id}]};
      if (sql.includes('WITH ORDINALITY')) return {rows:[structuredClone(native)]};
      if (sql.includes('serve.session_roster')) throw Object.assign(new Error('session_roster unavailable'),{code});
      return {rows:[]};
    }};
    const catalog = new PgScreenplayCatalog(pool as any,pool.query);
    const request = () => catalog.entries('12',{demoId:'demo'},undefined,false,1);
    if (code === 'XX000') await assert.rejects(request,{code});
    else {
      const result = await request();
      assert.equal(result.length,1);
      assert.equal((result[0] as any).event.participants[0].handle,null);
    }
  }
});
