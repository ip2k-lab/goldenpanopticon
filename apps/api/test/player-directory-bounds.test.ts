import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DIRECTORY_MAX_BYTES,DIRECTORY_OBSERVATION_MAX_BYTES,directoryFailure,validateDirectory,type DirectoryPayload} from '../src/player-directory-publish.js';
const demo='a'.repeat(64),steamid='76561197960265729';
function payload(nameBytes:number):DirectoryPayload{
 const name='n'.repeat(nameBytes);
 return {format:'tf2-player-directory-v3',snapshot_id:'17',dump_sha256:'d'.repeat(64),policy_inputs:{excluded:[],blocked:[],bindings:[],snapshot:['17',null]},demos:[demo],
  players:[{steamid,name,clip_count:1,aliases:[name],profile:{clip_count:1,session_count:1,alias_count:1,latest_name:name,
   first_seen:{name,steam_id:steamid,demo_id:demo,recorded_at:'2026-01-01T00:00:00.000001+00:00',basis:'earliest_known_session'},
   aliases:[{name,clip_count:1,session_count:1}],sessions:[{demo_id:demo,map:'map',recorded_at:'2026-01-01T00:00:00.000001+00:00',clip_count:1}]}}],
  search_summary:{count:1,bytes:100}};
}
test('the payload bound still applies to the final directory payload',()=>{
 // The name appears five times in the payload: size it to land just either side of 16 MiB.
 const fixed=Buffer.byteLength(JSON.stringify(payload(0)));
 const largest=Math.floor((DIRECTORY_MAX_BYTES-fixed)/5);
 const fits=payload(largest);assert.ok(Buffer.byteLength(JSON.stringify(fits))<=DIRECTORY_MAX_BYTES);validateDirectory(fits);
 const over=payload(largest+1);assert.ok(Buffer.byteLength(JSON.stringify(over))>DIRECTORY_MAX_BYTES);
 let failure:unknown;
 try{validateDirectory(over)}catch(error){failure=error}
 assert.deepEqual(directoryFailure(failure,'generate'),{error:'player_directory_failed',stage:'generate',invariant:'payload_bound'});
});
test('the intermediate observation bound is its own limit, above the payload bound',()=>{
 // Observations cost about 2.4x the payload they aggregate to. Bounding them by
 // the payload limit refused a 7.5 MB directory once the catalog passed 845 demos.
 assert.ok(DIRECTORY_OBSERVATION_MAX_BYTES>=2*DIRECTORY_MAX_BYTES);
 assert.deepEqual(directoryFailure(new assert.AssertionError({message:'Directory observations bound exceeded'}),'generate'),{error:'player_directory_failed',stage:'generate',invariant:'observation_bound'});
});
