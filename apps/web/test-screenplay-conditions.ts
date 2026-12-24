import assert from 'node:assert/strict';
import {conditionAction} from './src/screenplay-conditions.ts';
import {eventAction} from './src/screenplay-state.ts';
const phrases={condition_blast_jump:'blast-jumps.',condition_invulnerable:'becomes invulnerable.',condition_critical_boost:'gains a critical boost.'};
for(const [kind,phrase]of Object.entries(phrases)){
 assert.equal(conditionAction({kind}),`The player ${phrase}`);
 assert.equal(eventAction({kind,event_id:'synthetic',demo_id:'synthetic',demo_time_ms:0,actor_handle:'Synthetic player'}),`Synthetic player ${phrase}`);
 assert.equal(conditionAction({kind,actor_identity_status:'corroborated',actor_steam_id:'76561198000000001'}),`Player 76561198000000001 ${phrase}`);
 const text=conditionAction({kind,actor_handle:'<img src=x onerror=alert(1)>'})!;
 assert.equal(text,`<img src=x onerror=alert(1)> ${phrase}`); // plain string for existing Vue interpolation
 assert.ok(!/rocket|sticky|healer|Kritzkrieg|weapon/.test(text));
}
assert.equal(conditionAction({kind:'unapproved_condition'}),null);
assert.equal(eventAction({kind:'rocket_jump',event_id:'legacy',demo_id:'synthetic',demo_time_ms:0,actor_handle:'Synthetic player'}),'Synthetic player rocket-jumps.');
console.log('Condition sentence dispatch, inert text and legacy native jump behavior pass');
