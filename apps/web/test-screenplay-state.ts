import { localTimestamp } from './src/local-time.ts';
import assert from "node:assert/strict";
import { eventAction, advanceScene, featuresPlayer } from "./src/screenplay-state.ts";
import type { GameplayEvent } from "./src/screenplay-state.ts";
const event = {
  event_id: "synthetic",
  demo_id: "synthetic",
  demo_time_ms: 1000,
  kind: "player_changeclass",
  actor_handle: "ExamplePlayer",
  team: "red",
  player_class: "spy",
};
assert.equal(
  eventAction(event),
  "ExamplePlayer enters, now wearing a red Spy’s outfit.",
);
const observed: GameplayEvent = {
  ...event, kind: "player_spawn", actor_context_basis: "consecutive_spawn_events",
  actor_steam_id: "76561197960265739", actor_identity_status: "corroborated",
};
assert.equal(eventAction(observed), "ExamplePlayer enters, now wearing a red Spy’s outfit.");
assert.equal(eventAction({...observed, actor_context_basis:"game_event"}), "EXAMPLEPLAYER, a red Spy, enters.");
assert.equal(eventAction({...observed, actor_context_basis:undefined}), "EXAMPLEPLAYER, a red Spy, enters.");
for (const change of [
  {actor_identity_status:"userinfo_only"}, {actor_identity_status:null},
  {actor_steam_id:null}, {actor_steam_id:"76561197960265728"},
  {actor_steam_id:"76561202255233024"}, {actor_steam_id:"wrong"},
  {actor_steam_id:42}, {actor_handle:{}},
  {actor_is_world:true}, {actor_is_world:"true"}, {target_steam_id:"76561197960265740"},
  {target_handle:"OtherPlayer"}, {target_identity_status:"unresolved"},
  {team:"spectator"}, {team:"RED"}, {team:null}, {player_class:"invented"},
  {player_class:null}, {player_class:42},
  {participants:[{role:"assist",steam_id:null,handle:"OtherPlayer"}]},
  {participants:{}}, {participants:[null]}, {actor_context_basis:"consecutive_spawn_event"},
]) {
  const malformed = {...observed,...change} as unknown as GameplayEvent;
  assert.doesNotThrow(()=>eventAction(malformed));
  assert.ok(!eventAction(malformed)?.includes("now wearing"));
}
assert.equal(eventAction({...observed,kind:"player_changeclass"}), null);
// Rendering any page alone, backwards or repeatedly has identical prose.
const page = [observed,{...observed,event_id:"second",actor_context_basis:"game_event"}];
assert.deepEqual(page.map(eventAction), page.map(e=>eventAction({...e})));
assert.deepEqual([...page].reverse().map(eventAction),page.map(eventAction).reverse());
assert.equal(eventAction(page[0]),eventAction({...page[0]}));
assert.equal(
  eventAction({ ...event, kind: "player_chargedeployed" }),
  "ExamplePlayer deploys a charge (type unrecorded).",
);
assert.equal(
  eventAction({
    ...event,
    kind: "player_feign_death",
    death_flags_known: true,
    target_handle: "OtherPlayer",
  }),
  "OtherPlayer feigns death after an attack by ExamplePlayer.",
);
assert.equal(eventAction({ ...event, kind: "unverified_uber" }), null);
assert.equal(
  advanceScene({
    type: "event",
    event: { ...event, map: "cp_synthetic", callout: "yard" },
  }).label,
  "CP_SYNTHETIC",
);
assert.equal(
  advanceScene({
    type: "event",
    event: {
      ...event,
      map: "cp_synthetic",
      callout: "yard",
      callout_basis: "verified_source",
    },
  }).label,
  "CP_SYNTHETIC — YARD",
);
assert.equal(
  advanceScene({ type: "event", event }).label,
  "LOCATION UNRECORDED",
);
assert.equal(localTimestamp("2026-01-02T12:00:00Z"), new Intl.DateTimeFormat(undefined, {year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'}).format(new Date("2026-01-02T12:00:00Z")));
assert.equal(localTimestamp("invalid"), "Recording time unknown");
console.log("Screenplay verified action, honest scene headings and local timestamp checks passed");
const scene = advanceScene({
  type: "event",
  event: {
    ...event,
    map: "cp_synthetic",
    callout: "Yard",
    callout_basis: "source",
    environment_value: "EXT",
    environment_basis: "actor_bsp_geometry",
    environment_confidence: 0.8,
  },
});
assert.equal(scene.label, "EXT. CP_SYNTHETIC — YARD");
assert.equal(scene.estimated, true);
assert.match(scene.provenance!, /actor map geometry/);
assert.equal(
  advanceScene(
    {
      type: "event",
      event: {
        ...event,
        actor_handle: null,
        map: "cp_synthetic",
        kind: "teamplay_round_start",
      },
    },
    scene,
  ),
  scene,
  "global event does not move actor location",
);

assert.equal(
  eventAction({
    ...event,
    kind: "player_death",
    target_handle: "OtherPlayer",
    headshot: true,
    death_flags_known: true,
    kill_detail: "headshot",
    participants: [
      {
        role: "assist",
        steam_id: null,
        identity_status: "unresolved",
        handle: "Helper",
      },
    ],
  }),
  "ExamplePlayer headshots OtherPlayer. Helper assists.",
);
assert.equal(
  eventAction({ ...event, kind: "rocket_jump" }),
  "ExamplePlayer rocket-jumps.",
);

assert.equal(
  eventAction({
    ...event,
    kind: "object_destroyed",
    target_status: "present",
    target_handle: "Owner",
    object_type: "sentrygun",
  }),
  "ExamplePlayer destroys Owner’s Sentry Gun.",
);
assert.equal(
  eventAction({
    ...event,
    kind: "object_destroyed",
    target_status: "unknown",
    target_handle: "Ignored",
    object_type: "sapper",
  }),
  "ExamplePlayer destroys a Sapper.",
);
assert.equal(
  eventAction({
    ...event,
    kind: "teamplay_capture_blocked",
    target_status: "none",
  }),
  "ExamplePlayer blocks a capture.",
);

const mapContext = {
  method_revision: "bsp-world-rays-v1", context_status: "estimated", entity_lump_authenticated: false,
  landmark_kind: "control_point", landmark_index: 0, landmark_basis: "actor_bsp_landmark",
  landmark_distance_units: 120, landmark_confidence: 0.55, landmark_line_of_sight: true,
};
const contextEvent = { ...event, map: "cp_synthetic", environment_value: "EXT" as const,
  environment_basis: "actor_bsp_geometry", environment_confidence: 0.85, map_context: mapContext };
const mappedScene = advanceScene({ type: "event", event: contextEvent });
assert.equal(mappedScene.label, "EXT. CP_SYNTHETIC — NEAR A CHECKPOINT");
assert.equal(mappedScene.estimated, true);
assert.match(mappedScene.provenance!, /confidence 85%/);
assert.match(mappedScene.provenance!, /confidence 55%/);
assert.match(mappedScene.provenance!, /entity lump unauthenticated/);
assert.equal(advanceScene({ type: "event", event: { ...contextEvent, map_context: { ...mapContext, landmark_index: 7 } } }).label,
  "EXT. CP_SYNTHETIC — NEAR A CHECKPOINT");
assert.equal(advanceScene({ type: "event", event: { ...contextEvent, map_context: { ...mapContext, landmark_name: "Synthetic gate" } } }).label,
  "EXT. CP_SYNTHETIC — NEAR SYNTHETIC GATE");
for (const name of ['#Missing_Key', 'X', 'Point', ' evil ', '<unsafe>']) {
  assert.equal(advanceScene({ type: "event", event: { ...contextEvent, map_context: { ...mapContext, landmark_name: name } } }).label,
    "EXT. CP_SYNTHETIC — NEAR A CHECKPOINT");
}
assert.equal(eventAction({ ...event, kind: 'teamplay_point_captured', objective_name: 'Point A' }), 'Point A is captured.');
assert.equal(eventAction({ ...event, kind: 'teamplay_capture_blocked', objective_name: 'Synthetic gate' }), 'ExamplePlayer blocks a capture at Synthetic gate.');
assert.equal(eventAction({ ...event, kind: 'teamplay_point_captured', objective_name: '#Missing_Key' }), 'A control point is captured.');
for (const delta of [{ landmark_index: 8 }, { landmark_confidence: 0.56 }, { landmark_line_of_sight: false },
  { method_revision: "future-v2" }, { entity_lump_authenticated: true }, { landmark_distance_units: Infinity }]) {
  assert.ok(!advanceScene({ type: "event", event: { ...contextEvent, map_context: { ...mapContext, ...delta } } }).label.includes("CHECKPOINT"));
}
assert.equal(advanceScene({ type: "event", event: { ...contextEvent, map_context: null,
  environment_value: undefined, environment_basis: null } }).label, "CP_SYNTHETIC");
console.log("Typed009 estimated checkpoint index/confidence contract passed");

const { entriesFor, entryDemo, chatMarker, readEventPreference, eventPreferenceKey } = await import("./src/screenplay-state.ts");
const chat = { chat_id: "synthetic-chat", demo_id: "synthetic", source_ordinal: 3, demo_tick: 20,
  demo_time_ms: 2000, round_number: 1, round_time_ms: 2000, steam_id: "synthetic-sender",
  handle: "Actual handle", channel: "team", is_dead: null, text: "Typed <safe> text" };
const chatEntry = {type:"chat" as const,chat};
assert.equal(entryDemo(chatEntry), "synthetic");
assert.equal(chatMarker(chat), "team chat");
assert.equal(chatMarker({...chat, channel:"global"}), "text chat");
assert.equal(advanceScene(chatEntry, scene), scene, "chat preserves existing scene context");
const mixed = [chatEntry, {type:"event" as const,event}];
assert.deepEqual(entriesFor({entries:mixed,lines:[],token:"test",snapshot:"1",expires:"",scope:{},next:null,previous:null}), mixed);
assert.equal("audio_url" in chat, false);
assert.equal("words" in chat, false);
assert.equal(readEventPreference(), true, "unavailable storage defaults on");
Object.defineProperty(globalThis, "localStorage", {configurable:true, value:{getItem:(key:string) => key === eventPreferenceKey ? "0" : null}});
assert.equal(readEventPreference(), false);
Object.defineProperty(globalThis, "localStorage", {configurable:true, value:{getItem:() => "1"}});
assert.equal(readEventPreference(), true);
delete (globalThis as {localStorage?:unknown}).localStorage;
console.log("Chat identity, scene continuity and event preference defaults passed");

const native = { event_id: 'a'.repeat(64), demo_id: 'synthetic', demo_time_ms: 500,
  kind: 'player_healed', participants: [
    {role:'patient',steam_id:'76561198000000000',handle:'Synthetic patient'},
    {role:'healer',steam_id:'76561198000000001',handle:null},
  ] };
assert.equal(eventAction(native), 'Player 76561198000000001 heals Synthetic patient.');
const nativeCases: [string, string[], string][] = [
  ['player_healed',['patient','healer'],'Player 76561198000000000 heals Player 76561198000000000.'],
  ['player_hurt',['attacker','victim'],'Player 76561198000000000 hurts Player 76561198000000000.'],
  ['player_builtobject',['subject'],'Player 76561198000000000 builds a building.'],
  ['player_carryobject',['subject'],'Player 76561198000000000 picks up a building.'],
  ['player_dropobject',['subject'],'Player 76561198000000000 puts down a building.'],
  ['player_teleported',['traveller','builder'],'Player 76561198000000000 uses a teleporter built by Player 76561198000000000.'],
  ['player_stunned',['stunner','victim'],'Player 76561198000000000 stuns Player 76561198000000000.'],
  ['controlpoint_starttouch',['subject'],'Player 76561198000000000 enters a capture area.'],
  ['controlpoint_endtouch',['subject'],'Player 76561198000000000 leaves a capture area.'],
];
for (const [kind, roles, action] of nativeCases) {
  assert.equal(eventAction({...native,kind,participants:roles.map(role=>({role,steam_id:'76561198000000000',handle:null}))}), action);
}
assert.equal(eventAction({...native,participants:[]}), null);
assert.equal(eventAction({...native,participants:[...native.participants].reverse()}), null);
const markup = '<img src=x onerror=alert(1)>';
assert.equal(eventAction({...native,participants:native.participants.map(p=>({...p,handle:markup}))}), `${markup} heals ${markup}.`);
assert.equal(advanceScene({type:'event',event:native}, scene), scene, 'native event cannot invent scene geography');
console.log('Reviewed native meanings, ordered roles and unknown-handle fallbacks passed');

for (const kind of ['controlpoint_starttouch', 'controlpoint_endtouch']) {
  const touch = {...native,kind,participants:[{role:'subject',steam_id:'76561198000000000',handle:markup}]};
  const verb = kind === 'controlpoint_starttouch' ? 'enters' : 'leaves';
  assert.equal(eventAction(touch), `${markup} ${verb} a capture area.`);
  assert.equal(advanceScene({type:'event',event:touch}, scene), scene, 'touch does not identify a map area');
  for (const participants of [[], [{role:'patient',steam_id:'76561198000000000',handle:null}],
    [{role:'subject',steam_id:null,handle:'UNVERIFIED'}],
    [{role:'subject',steam_id:'76561197960265728',handle:'UNVERIFIED'}],
    [{role:'subject',steam_id:'76561202255233024',handle:'UNVERIFIED'}],
    [{role:'subject',steam_id:' 76561198000000000',handle:'UNVERIFIED'}],
    [...touch.participants,...touch.participants], [...native.participants].reverse()])
    assert.equal(eventAction({...touch,participants}), null);
}
console.log('Capture-area touch labels, canonical subjects and unchanged scene context passed');

// A rejected native action must not fall into the unrelated rich event formatter.
for (const [kind] of nativeCases) {
  for (const participants of [{}, 'unsafe', [null], [undefined], [1], [false]]) {
    assert.equal(eventAction({...native, kind, participants} as unknown as Parameters<typeof eventAction>[0]), null,
      `${kind} rejects malformed participant containers without a rich-event fallback`);
  }
}
console.log('Closed native dispatch rejects malformed participants without throwing');

const target = "76561197960265740";
assert.ok(featuresPlayer({type:"event",event:observed}, observed.actor_steam_id!));
assert.ok(featuresPlayer({type:"event",event:{...event,target_steam_id:target}}, target));
assert.ok(featuresPlayer({type:"event",event:{...event,participants:[{role:"assist",steam_id:target,handle:"Helper"}]}}, target));
assert.equal(featuresPlayer({type:"event",event:{...event,actor_handle:target}}, target),false);

// Confirmed deaths and damage details depend on typed native observations.
const combat: GameplayEvent = {
  event_id: "combat", demo_id: "synthetic", demo_time_ms: 1000,
  kind: "player_death", death_flags_known: true,
  actor_steam_id: "76561198000000001", actor_identity_status: "corroborated", actor_handle: "Attacker",
  target_steam_id: "76561198000000002", target_identity_status: "corroborated", target_handle: "Victim",
};
assert.equal(eventAction(combat), "Attacker kills Victim.");
assert.equal(eventAction({...combat,kill_detail:"headshot"}), "Attacker headshots Victim.");
assert.equal(eventAction({...combat,kill_detail:"backstab"}), "Attacker backstabs Victim.");
for (const kill_detail of [undefined,null]) {
  assert.equal(eventAction({...combat,kill_detail,headshot:true}), "Attacker kills Victim.", "legacy boolean never supplies typed provenance");
}
assert.equal(eventAction({...combat,kill_detail:"decapitation"} as unknown as GameplayEvent), "Attacker kills Victim.");
assert.equal(eventAction({...combat,weapon:"sniperrifle",custom_kill:20} as unknown as GameplayEvent), "Attacker kills Victim.", "raw extras and weapon strings cannot classify damage");
for (const death_flags_known of [undefined,null,false,"true",1]) {
  for (const kind of ["player_death","player_feign_death"]) {
    assert.equal(eventAction({...combat,kind,death_flags_known,kill_detail:"headshot",headshot:true} as unknown as GameplayEvent),
      "A death event is recorded for Victim, involving Attacker.");
  }
}
for (const kill_detail of [undefined,"headshot","backstab"] as const) {
  assert.equal(eventAction({...combat,kind:"player_feign_death",kill_detail}), "Victim feigns death after an attack by Attacker.", "feign is never phrased as a kill");
}
const world = {...combat,actor_is_world:true,actor_handle:"STALE WORLD HANDLE",kill_detail:"headshot" as const};
assert.equal(eventAction(world), "Victim dies.");
assert.equal(eventAction({...world,kind:"player_feign_death"}), "Victim feigns death.");
assert.equal(eventAction({...world,death_flags_known:null}), "A death event is recorded for Victim.");
const selfDeath = {...combat,actor_steam_id:combat.target_steam_id,actor_handle:"Earlier handle"};
assert.equal(eventAction(selfDeath), "Victim dies from self-inflicted damage.");
assert.equal(eventAction({...selfDeath,kind:"player_feign_death"}), "Victim feigns death after self-inflicted damage.");
for (const change of [{actor_identity_status:"unresolved"},{target_identity_status:"unresolved"},{actor_steam_id:null,target_steam_id:null},{actor_steam_id:"invalid",target_steam_id:"invalid"}]) {
  assert.ok(!eventAction({...selfDeath,...change})?.includes("self-inflicted"), "self death requires matching corroborated public IDs");
}
assert.equal(eventAction({...combat,actor_handle:"Same handle",target_handle:"Same handle"}), "Same handle kills Same handle.", "equal handles do not prove self identity");
assert.equal(eventAction({...combat,custom_kill:6} as unknown as GameplayEvent), "Attacker kills Victim.");
assert.equal(eventAction({...combat,actor_handle:null,target_handle:null}), "Player 76561198000000001 kills Player 76561198000000002.");
assert.equal(eventAction({...combat,actor_handle:null,actor_steam_id:null}), "Victim dies.");
assert.equal(eventAction({...combat,target_handle:null,target_steam_id:null}), "Attacker kills an unidentified player.");
const assisted = {...combat,kill_detail:"backstab" as const,participants:[
  {role:"assist",steam_id:null,handle:"Helper"},{role:"assist",steam_id:null,handle:"Helper"},
  {role:"assist",steam_id:null,handle:"Other helper"},{role:"victim",steam_id:null,handle:"Not an assistant"},
]};
assert.equal(eventAction(assisted), "Attacker backstabs Victim. Helper, Other helper assist.");
assert.equal(eventAction({...assisted,kind:"player_feign_death"}), "Victim feigns death after an attack by Attacker. Helper, Other helper assist.");
assert.equal(eventAction({...assisted,death_flags_known:false}), "A death event is recorded for Victim, involving Attacker. Helper, Other helper assist.");
const combatPage=[combat,{...combat,kind:"player_feign_death"},assisted,selfDeath,world];
assert.deepEqual(combatPage.map(eventAction),[...combatPage].reverse().map(eventAction).reverse());
console.log("Grounded combat, legacy ambiguity, world/self identity and assist formatting passed");

assert.equal(eventAction({...combat,death_flags_known:null,target_handle:null,target_steam_id:null}), "A death event is recorded for an unidentified player, involving Attacker.");
