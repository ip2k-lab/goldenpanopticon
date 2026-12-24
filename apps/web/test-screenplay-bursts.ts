import assert from 'node:assert/strict';
import { screenplayBurst } from './src/screenplay-bursts.ts';
import { advanceScene, type ScreenplayEntry, type GameplayEvent } from './src/screenplay-state.ts';
const a = '76561198000000001', b = '76561198000000002', c = '76561198000000003';
let nextId = 0;
const event = (time: number | null, changes: Partial<GameplayEvent> = {}): ScreenplayEntry => ({ type: 'event', event: {
  event_id: `e${nextId++}`, demo_id: 'demo', kind: 'player_hurt', demo_tick: 10, demo_time_ms: time, round_number: null,
  participants: [{ role: 'attacker', steam_id: a, handle: 'A' }, { role: 'victim', steam_id: b, handle: 'B' }], ...changes
}});
const burst = (items: ScreenplayEntry[]) => screenplayBurst(items, 0, advanceScene(items[0]));
assert.equal(burst([event(120), event(120), event(120)]), 2);
assert.equal(burst([event(120), event(121)]), 0);
assert.equal(burst([event(120, {event_id:'same'}), event(120, {event_id:'same'})]), 0);
assert.equal(burst([event(120), event(120, {demo_tick:11})]), 0);
assert.equal(burst([event(120, {demo_tick:undefined}), event(120)]), 0);
assert.equal(burst([event(null), event(120)]), 0);
for (const change of [{demo_id:'other'}, {round_number:2}, {kind:'player_stunned'}, {weapon_icon:'weapon'}, {headshot:true},
  {participants:[{role:'attacker',steam_id:a,handle:'A'},{role:'victim',steam_id:c,handle:'B'}]},
  {participants:[{role:'attacker',steam_id:a,handle:'Changed'},{role:'victim',steam_id:b,handle:'B'}]},
  {participants:[{role:'attacker',steam_id:null,handle:'A'},{role:'victim',steam_id:b,handle:'B'}]}] as Partial<GameplayEvent>[]) {
  assert.equal(burst([event(120), event(120, change)]), 0);
}
const chat: ScreenplayEntry = {type:'chat',chat:{chat_id:'c',demo_id:'demo',source_ordinal:1,demo_tick:1,demo_time_ms:120,round_number:1,round_time_ms:100,steam_id:null,handle:'A',channel:'all',is_dead:false,text:'hello'}};
assert.equal(burst([event(120), chat, event(120)]), 0);
const healed = (t:number) => event(t, {kind:'player_healed',round_number:1,participants:[{role:'patient',steam_id:b,handle:'B'},{role:'healer',steam_id:a,handle:'A'}]});
assert.equal(burst([healed(0), healed(120)]), 1);
console.log('Damage grouping retains same-tick identity, context and entry barriers.');
