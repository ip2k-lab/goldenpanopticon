import assert from 'node:assert/strict';
import { killWeaponName, worldDeathCause } from './src/screenplay-weapons.ts';
import { eventAction, type GameplayEvent } from './src/screenplay-state.ts';
const combat: GameplayEvent = {event_id:'synthetic',demo_id:'synthetic',kind:'player_death',demo_time_ms:1,
  actor_handle:'Foo',target_handle:'Bar',death_flags_known:true,
  actor_steam_id:'76561198000000001',actor_identity_status:'corroborated',
  target_steam_id:'76561198000000002',target_identity_status:'corroborated'};
// Every source token in the target's 23-token aggregate has a grounded outcome.
const labels = {
  world:null, flamethrower:'Flame Thrower', tf_projectile_pipe:'Grenade Launcher',
  sydney_sleeper:'Sydney Sleeper',ubersaw:'Übersaw',tf_projectile_rocket:'Rocket Launcher',
  letranger:"L'Étranger",knife:'Knife',market_gardener:'Market Gardener',scorch_shot:'Scorch Shot',
  scattergun:'Scattergun',tomislav:'Tomislav',awper_hand:'AWPer Hand',spy_cicle:'Spy-Cicle',
  shotgun_pyro:'Shotgun',obj_sentrygun2:'Sentry Gun',battleaxe:"Scotsman's Skullcutter",
  frontier_justice:'Frontier Justice',wrangler_kill:'Sentry Gun',obj_sentrygun:'Sentry Gun',
  obj_sentrygun3:'Sentry Gun',pep_pistol:"Pretty Boy's Pocket Pistol",backburner:'Backburner',
};
assert.equal(Object.keys(labels).length,23);
for (const [weapon_log_classname, expected] of Object.entries(labels))
  assert.equal(killWeaponName({weapon_log_classname}), expected,weapon_log_classname);
// Stock weapons commonly omit item_logname; resolve canonical baseitem classes.
const stock = {bat:'Bat',bottle:'Bottle',fireaxe:'Fire Axe',club:'Kukri',knife:'Knife',fists:'Fists',
  shovel:'Shovel',wrench:'Wrench',bonesaw:'Bonesaw',shotgun:'Shotgun',scattergun:'Scattergun',
  sniperrifle:'Sniper Rifle',minigun:'Minigun',smg:'SMG',syringegun_medic:'Syringe Gun',
  rocketlauncher:'Rocket Launcher',grenadelauncher:'Grenade Launcher',pipebomblauncher:'Stickybomb Launcher',
  flamethrower:'Flame Thrower',pistol:'Pistol',revolver:'Revolver'};
assert.equal(Object.keys(stock).length,21);
for (const [weapon_icon,expected] of Object.entries(stock)) assert.equal(killWeaponName({weapon_icon}),expected,weapon_icon);
assert.equal(eventAction({...combat,weapon_icon:'bat',weapon_def_index:0}),'Foo frags Bar with the Bat.');
assert.equal(eventAction({...combat,weapon_log_classname:'wrench'}),'Foo frags Bar with the Wrench.');
assert.equal(killWeaponName({weapon_icon:'pistol_scout'}),'Pistol');
assert.equal(killWeaponName({weapon_def_index:0}),null,'zero is recorded evidence, not weapon identification');
assert.equal(eventAction({...combat,weapon_log_classname:'tf_projectile_rocket'}),'Foo frags Bar with the Rocket Launcher.');
assert.equal(eventAction({...combat,weapon_log_classname:'awper_hand',weapon_icon:'sniperrifle',kill_detail:'headshot'}),'Foo headshots Bar with the AWPer Hand.');
assert.equal(eventAction({...combat,weapon_log_classname:'spy_cicle',weapon_icon:'knife',kill_detail:'backstab'}),'Foo backstabs Bar with the Spy-Cicle.');
assert.equal(eventAction({...combat,weapon_log_classname:'battleaxe'}),"Foo frags Bar with the Scotsman's Skullcutter.");
assert.equal(eventAction({...combat,weapon_log_classname:'tomislav',participants:[{role:'assist',steam_id:null,handle:'Helper'}]}),'Foo frags Bar with the Tomislav. Helper assists.');
for (const weapon_log_classname of ['tf_projectile_rocket','sydney_sleeper','letranger','scorch_shot'])
  assert.equal(eventAction({...combat,weapon_log_classname,kill_detail:'headshot'}),'Foo headshots Bar.', 'incompatible weapon does not adorn headshot');
assert.equal(eventAction({...combat,weapon_log_classname:'sniperrifle',kill_detail:'backstab'}),'Foo backstabs Bar.');
for (const value of [undefined,null,'','unknown_weapon','__proto__','constructor','toString','awper_hand_suffix','AWPER_HAND','tf_weapon_awper_hand','tf_projectile_rocket\n','<img src=x onerror=alert(1)>','x'.repeat(97),{},42])
  assert.equal(killWeaponName({weapon_log_classname:value} as never),null,String(value));
assert.equal(killWeaponName({weapon_log_classname:'unknown_weapon',weapon_icon:'sniperrifle'}),null);
assert.equal(killWeaponName({weapon_icon:'sniperrifle'}),'Sniper Rifle');
assert.equal(killWeaponName({weapon_def_index:851}),null,'item index alone may be a held-item fallback');
assert.equal(killWeaponName({weapon_log_classname:'world',weapon_icon:'sniperrifle',weapon_def_index:851}),null);
assert.equal(killWeaponName({weapon_log_classname:'tomislav',weapon_def_index:851}),'Tomislav');
for (const changes of [{actor_is_world:true},{actor_steam_id:combat.target_steam_id},
  {kind:'player_feign_death'},{death_flags_known:null},{death_flags_known:false},
  {actor_handle:null,actor_steam_id:null}]) {
  const event = {...combat,...changes};
  assert.equal(eventAction({...event,weapon_log_classname:'awper_hand',weapon_def_index:851}),eventAction(event));
}
assert.equal(eventAction({...combat,weapon_log_classname:'unknown_weapon'}),eventAction(combat));
console.log('recorded weapon naming and safe kill phrasing passed');

const world = {...combat, actor_is_world:true, actor_handle:null, actor_steam_id:null};
const causes = {eyeball_rocket:'an eyeball rocket',spellbook_skeleton:'a skeleton',
  crocodile:'a crocodile',shark:'a shark',piranha:'a piranha',
  headtaker:"the Horseless Headless Horsemann's Headtaker"};
for (const [weapon_log_classname,cause] of Object.entries(causes)) {
  const event = {...world,weapon_log_classname};
  assert.equal(worldDeathCause(event),cause);
  assert.equal(eventAction(event),`Bar dies from ${cause}.`);
  assert.equal(eventAction({...event,kind:'player_feign_death'}),`Bar feigns death after damage from ${cause}.`);
  assert.equal(eventAction({...event,death_flags_known:false}),'A death event is recorded for Bar.');
  assert.equal(eventAction({...event,actor_handle:'Stale player label'}),`Bar dies from ${cause}.`);
  assert.equal(eventAction({...event,actor_is_world:false}),'Bar dies.','unresolved player is not a world source');
  assert.equal(eventAction({...world,weapon_log_classname:'world',weapon_icon:weapon_log_classname}),`Bar dies from ${cause}.`);
}
for (const weapon_log_classname of ['world','worldspawn','unknown','rocketlauncher','awper_hand','__proto__','headtaker_suffix','crocodile\n']) {
  assert.equal(eventAction({...world,weapon_log_classname,weapon_def_index:266}),'Bar dies.');
  assert.equal(eventAction({...world,kind:'player_feign_death',weapon_log_classname}),'Bar feigns death.');
}
assert.equal(worldDeathCause({weapon_log_classname:'awper_hand',weapon_icon:'crocodile'}),null,'conflicting specific log is not reinterpreted');
assert.equal(worldDeathCause({weapon_log_classname:'unknown',weapon_icon:'crocodile'}),null);
assert.equal(worldDeathCause({weapon_icon:'crocodile'}),'a crocodile');
assert.equal(worldDeathCause({weapon_def_index:266}),null);

assert.equal(worldDeathCause({weapon_log_classname:'eyeball_rocket',weapon_icon:'crocodile'}),null);
