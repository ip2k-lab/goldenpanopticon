// Feed only the generated CLI fixture from extractor/tests/outfit.rs. No DB or replay input.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {prepareGameplay} from '../publish/gameplay.mjs';
import {eventAction} from './src/screenplay-state.ts';

const raw = await readFile(process.env.TF2_OUTFIT_SYNTHETIC_FIXTURE);
const sidecar = JSON.parse(raw);
assert.equal(sidecar.source.parser_revision,'synthetic-outfit-test');
assert.equal(sidecar.map,'synthetic');
assert.ok(sidecar.events.every(e=>e.actor?.handle==='ExamplePlayer'));
// Caller-reserved publisher generation is normally supplied by the batch layer.
sidecar.source.generation=1;
const digest=createHash('sha256').update(raw).digest('hex');
const rows=prepareGameplay(sidecar,digest,{source:{map:'synthetic'}}).events;
assert.equal(rows.length,3);
assert.deepEqual(rows.map(e=>e.kind),['player_spawn','player_spawn','player_spawn']);
assert.deepEqual(rows.map(e=>e.source_ordinal),[1,2,3]);
assert.deepEqual(rows.map(e=>e.event_id),sidecar.events.map(e=>digest+'_'+e.event_id));
assert.deepEqual(rows.map(e=>e.actor_context_basis),['game_event','game_event','consecutive_spawn_events']);
const actions=rows.map(e=>eventAction({...e,demo_id:sidecar.source.sha256}));
assert.deepEqual(actions,[
  'EXAMPLEPLAYER, a red Scout, enters.',
  'EXAMPLEPLAYER, a red Scout, enters.',
  'ExamplePlayer enters, now wearing a red Spy’s outfit.',
]);
// No browser state or preceding page is needed for the observed-spawn copy.
assert.equal(eventAction({...rows[2],demo_id:sidecar.source.sha256}),actions[2]);
assert.deepEqual([...rows].reverse().map(e=>eventAction({...e,demo_id:sidecar.source.sha256})),[...actions].reverse());
console.log('Synthetic maintained-parser -> publisher -> screenplay: 3 spawns, 3 actions; stable keys, counts and page-independent prose');
