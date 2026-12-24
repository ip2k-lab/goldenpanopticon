import assert from 'node:assert/strict';
import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { createServer } from 'vite';

// Compile/render the actual Vue surfaces; interpolation must escape action/handle/chat text.
const vite = await createServer({ root: new URL('.', import.meta.url).pathname, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, watch: null, hmr: false, ws: false }, appType: 'custom' });
try {
  const { default: Screenplay } = await vite.ssrLoadModule('/src/ScreenplayDocument.vue');
  const { default: Table } = await vite.ssrLoadModule('/src/VoiceLineTable.vue');
  const markup = '<img src=x onerror=alert(1)>', escaped = '&lt;img src=x onerror=alert(1)&gt;';
  const meanings = [
    ['player_healed',['patient','healer'],'heals'], ['player_hurt',['attacker','victim'],'hurts'],
    ['player_builtobject',['subject'],'builds a building'], ['player_carryobject',['subject'],'picks up a building'],
    ['player_dropobject',['subject'],'puts down a building'], ['player_teleported',['traveller','builder'],'uses a teleporter built by'],
    ['player_stunned',['stunner','victim'],'stuns'],
    ['controlpoint_starttouch',['subject'],'enters a capture area'],
    ['controlpoint_endtouch',['subject'],'leaves a capture area'],
  ];
  const entries = meanings.map(([kind, roles], i) => ({type:'event',event:{
    event_id:String(i).padStart(64,'0'),demo_id:'synthetic',kind,source_ordinal:i+1,demo_time_ms:i*10,
    recorded_at:'2026-01-01T00:00:00.000Z',recorded_at_basis:'source.session_at_listing',
    participants:roles.map(role=>({role,steam_id:'76561198000000000',handle:markup})),
  }}));
  // Private extras cannot supply actor, area, prose or classes to either formatter.
  for (const entry of entries.filter(e => e.event.kind.startsWith('controlpoint_'))) {
    Object.assign(entry.event, {area:'PRIVATE AREA',index:17,player:2,raw:'PRIVATE RAW',text:'PRIVATE PROSE',
      actor_handle:'PRIVATE ACTOR',player_class:'medic',participants:entry.event.participants.map(p=>({...p,evidence:'PRIVATE EVIDENCE'}))});
  }
  // Both renderers share grounded combat phrasing and escape both named roles.
  const combatPhrases = [
    ['player_death', undefined, true, 'kills'],
    ['player_death', 'headshot', true, 'headshots'],
    ['player_death', 'backstab', true, 'backstabs'],
    ['player_feign_death', 'headshot', true, 'feigns death after an attack by'],
    ['player_death', 'headshot', null, 'A death event is recorded for'],
  ];
  for (const [kind,kill_detail,death_flags_known] of combatPhrases) entries.push({type:'event',event:{
    event_id:'combat-'+entries.length,demo_id:'synthetic',kind,demo_time_ms:80,
    actor_handle:markup,target_handle:markup,death_flags_known,kill_detail,
    actor_steam_id:'76561198000000001',actor_identity_status:'corroborated',
    target_steam_id:'76561198000000002',target_identity_status:'corroborated',
  }});
  const weaponPhrases = [
    ['bat','bat',null,'frags','Bat'],
    ['awper_hand','sniperrifle','headshot','headshots','AWPer Hand'],
    ['tf_projectile_rocket','tf_projectile_rocket',null,'frags','Rocket Launcher'],
    ['spy_cicle','knife','backstab','backstabs','Spy-Cicle'],
    ['battleaxe','battleaxe',null,'frags',"Scotsman's Skullcutter"],
  ];
  for (const [weapon_log_classname,weapon_icon,kill_detail] of weaponPhrases) entries.push({type:'event',event:{
    event_id:'weapon-'+entries.length,demo_id:'synthetic',kind:'player_death',demo_time_ms:80,
    actor_handle:markup,target_handle:markup,death_flags_known:true,kill_detail,weapon_log_classname,weapon_icon,
  }});
  const worldPhrases = [
    ['eyeball_rocket','player_death','dies from an eyeball rocket.'],
    ['spellbook_skeleton','player_death','dies from a skeleton.'],
    ['crocodile','player_death','dies from a crocodile.'],
    ['headtaker','player_death',"dies from the Horseless Headless Horsemann's Headtaker."],
    ['crocodile','player_feign_death','feigns death after damage from a crocodile.'],
  ];
  for (const [weapon_log_classname,kind] of worldPhrases) entries.push({type:'event',event:{
    event_id:'world-'+entries.length,demo_id:'synthetic',kind,demo_time_ms:80,
    actor_is_world:true,actor_handle:'PRIVATE WORLD ATTACKER',target_handle:markup,
    death_flags_known:true,weapon_log_classname,weapon_icon:weapon_log_classname,
  }});
  entries.push({type:'event',event:{event_id:'unsafe-weapon',demo_id:'synthetic',kind:'player_death',demo_time_ms:80,
    actor_handle:markup,target_handle:markup,death_flags_known:true,weapon_log_classname:'PRIVATE_WEAPON_UNKNOWN'}});
  const { nativePlayerAction, isNativePlayerActionKind } = await vite.ssrLoadModule('/src/screenplay-player-events.ts');
  for (const [kind] of meanings) assert.equal(isNativePlayerActionKind(kind),true);
  for (const kind of ['player_spawn','controlpoint_touch','__proto__','private_unknown']) assert.equal(isNativePlayerActionKind(kind),false);
  // These cannot leave the API adapter. Test formatter rejection directly: the
  // unowned legacy eventAction caller falls through to rich formatting on null.
  for (const participants of [{},[null]]) for (const kind of ['controlpoint_starttouch','controlpoint_endtouch'])
    assert.equal(nativePlayerAction({kind,participants}), null);
  for (const participants of [undefined,null,[],
    [{role:'victim',steam_id:'76561198000000000',handle:'UNVERIFIED SUBJECT'}],
    [{role:'subject',steam_id:null,handle:'UNVERIFIED SUBJECT'}],
    [{role:'subject',steam_id:'00000000000000000',handle:'UNVERIFIED SUBJECT'}],
    [{role:'subject',steam_id:'76561198000000000',handle:'UNVERIFIED SUBJECT'},{role:'subject',steam_id:'76561198000000000'}]])
    entries.push({type:'event',event:{event_id:'invalid-touch',demo_id:'synthetic',kind:'controlpoint_starttouch',demo_time_ms:80,participants}});
  entries.push({type:'event',event:{event_id:'rich',demo_id:'synthetic',kind:'player_spawn',demo_time_ms:80,
    actor_handle:'Synthetic builder',team:'RED',player_class:'engineer',map:'cp_synthetic'}});
  entries.push({type:'chat',chat:{chat_id:'synthetic-chat',demo_id:'synthetic',demo_time_ms:90,handle:markup,
    steam_id:'76561198000000000',channel:'team',is_dead:false,text:markup}});
  entries.push({type:'event',event:{event_id:'unknown',demo_id:'synthetic',kind:'private_unknown',demo_time_ms:100,
    actor_handle:'PRIVATE MUST NOT RENDER'}});
  for (const component of [Screenplay, Table]) {
    const html = await renderToString(createSSRApp(component, { entries, lines:[], selected:new Set(),selectionMode:false }));
    assert.ok(!html.includes('<img'), html);
    assert.ok(html.includes(escaped));
    for (const [, , phrase] of meanings) assert.ok(html.includes(phrase), phrase);
    const svgText = [...html.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)]
      .map(match => match[1].replace(/<[^>]*>/g, '')).join(' ');
    for (const [,,,phrase] of combatPhrases) assert.ok(html.includes(phrase) || svgText.includes(phrase), phrase);
    for (const [,,,verb,name] of weaponPhrases) {
      assert.ok(html.includes(verb) || svgText.includes(verb),verb);
      assert.ok(html.includes(name.replaceAll("'",'&#39;')) || html.includes(name) || svgText.includes(name.replaceAll("'",'&#39;')),name);
    }
    for (const [,,phrase] of worldPhrases) {
      const safe = phrase.replaceAll("'",'&#39;');
      assert.ok(html.includes(phrase) || html.includes(safe) || svgText.includes(safe),phrase);
    }
    assert.ok(!html.includes('PRIVATE WORLD ATTACKER'));
    assert.ok(!html.includes('PRIVATE_WEAPON_UNKNOWN'));
    assert.ok(html.includes('a RED Engineer'), 'existing rich class action retained');
    assert.ok(html.includes('team chat'), 'chat retained');
    for (const privateText of ['PRIVATE MUST NOT RENDER','PRIVATE AREA','PRIVATE RAW','PRIVATE PROSE','PRIVATE ACTOR','PRIVATE EVIDENCE','UNVERIFIED SUBJECT'])
      assert.ok(!html.includes(privateText), privateText);
    assert.ok(!html.includes('Medic') && !html.includes('Sentry Gun'), 'generic actions infer no class or object type');
  }
  const line = {clip_id:'synthetic-target',demo_id:'synthetic-demo',speaker_name:'Synthetic',steam_id:null,transcript:'Synthetic target line',recorded_at:'2026-01-01T00:00:00Z',demo_time_ms:1,round_time_ms:null,source_ordinal:1,audio_url:'/synthetic.wav',words:[]};
  for (const component of [Screenplay, Table]) {
    const html = await renderToString(createSSRApp(component, {entries:[{type:'voice',line}],lines:[line],selected:new Set(),selectionMode:false,highlightClipId:line.clip_id}));
    assert.match(html, /data-clip-id="synthetic-target"/);
    assert.match(html, /aria-current="location"/);
    assert.match(html, /reader-target/);
    if (component === Table) {
      assert.match(html, /<th scope="col">Line<\/th>/);
      assert.match(html, /clipId=synthetic-target(?:&amp;|&)view=screenplay/);
      assert.match(html, /Recorded \(local\)/); assert.match(html, /Time source/);
    }
  }
  console.log('Actual screenplay/table native rendering and escaped user text passed');
} finally { await vite.close(); }
