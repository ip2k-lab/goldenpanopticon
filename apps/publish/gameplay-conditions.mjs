import {createHash} from 'node:crypto';
import {gameplayFinality} from './gameplay-finality.mjs';

export const conditionPolicySha256 = '8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6';
export const conditionOrderScale = 1048576;
export const conditionKinds = Object.freeze(['condition_blast_jump','condition_invulnerable','condition_critical_boost']);
const kinds = new Set(conditionKinds), hex=/^[a-f0-9]{64}$/;
const integer=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const check=(ok,message)=>{if(!ok)throw Error(message);};
const nullish=n=>n===null||n===undefined;
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>keys.includes(k))&&keys.every(k=>Object.hasOwn(obj,k));
export const isConditionKind=kind=>kinds.has(kind);

/** Schema 1 remains closed to new rows. Schema 2 needs an independently injected binary pin. */
export function conditionEnvelope(sidecar, expectedParserRevision) {
  if(sidecar.schema_version===1){
    check(!sidecar.events.some(e=>isConditionKind(e?.kind)),'condition rows require schema 2');
    return false;
  }
  check(sidecar.schema_version===2,'invalid gameplay sidecar');
  const source=sidecar.source;
  check(typeof expectedParserRevision==='string'&&hex.test(expectedParserRevision)&&source?.parser_revision===expectedParserRevision,'condition parser revision not approved');
  check(source.condition_policy_sha256===conditionPolicySha256&&source.ordering==='native-game-event-gap-1048576-v1','unapproved condition policy or ordering');
  check(exact(source,['sha256','parser_revision','generation','condition_policy_sha256','ordering','completeness','last_certain_tick']),'unknown condition source field');
  gameplayFinality(source);
  const summary=sidecar.condition_summary;
  check(exact(summary,['native_messages','native_game_events','native_jump_family_present','counts'])&&integer(summary.native_messages,0,5000000)&&integer(summary.native_game_events,0,summary.native_messages)&&typeof summary.native_jump_family_present==='boolean','invalid condition summary');
  const countKeys=['resets','backward_tick','table_reset','visibility_or_delete_reset','enter_baselines','witnessed_rises','eligible_rises','endpoint_rejected','identity_or_clock_rejected','native_jump_suppressed','emitted_rises'];
  check(summary.counts&&typeof summary.counts==='object'&&!Array.isArray(summary.counts)&&Object.entries(summary.counts).every(([k,v])=>countKeys.includes(k)&&integer(v,0,5000000)),'invalid condition counts');
  check(Array.isArray(sidecar.event_order)&&sidecar.event_order.length===sidecar.events.length,'condition native ordering map required');
  let lastOrder=0;
  for(const [i,entry]of sidecar.event_order.entries()){
    check(exact(entry,['event_id','order_numerator'])&&entry.event_id===sidecar.events[i].event_id&&integer(entry.order_numerator,1,5000000*conditionOrderScale+100000)&&entry.order_numerator>lastOrder,'invalid condition native ordering map');
    check(Math.floor(entry.order_numerator/conditionOrderScale)<=summary.native_game_events,'native ordering map outside census');
    if(isConditionKind(sidecar.events[i].kind))check(entry.order_numerator%conditionOrderScale!==0,'rise cannot alias a native event order');
    lastOrder=entry.order_numerator;
  }
  let previous=[-1,-1,-1],emitted=0;
  const nativeJump=sidecar.events.some(e=>['rocket_jump','sticky_jump'].includes(e.kind));
  check(nativeJump===summary.native_jump_family_present,'inconsistent native jump deduplication');
  for(const [i,e]of sidecar.events.entries()) {
    check(e.source_ordinal===i+1&&e.ordinal===i+1,'schema 2 requires dense native ordering');
    const message=e.evidence?.native_message_ordinal;
    check(integer(message,1,summary.native_messages),'invalid native message ordinal');
    const condition=isConditionKind(e.kind);
    const entity=condition?e.evidence.entity_index:(e.evidence.native_entity_index??0);
    check(integer(entity,0,256),'invalid native entity ordering');
    const key=[message,entity,condition?conditionKinds.indexOf(e.kind)+1:0];
    check(key[0]>previous[0]||(key[0]===previous[0]&&(key[1]>previous[1]||(key[1]===previous[1]&&key[2]>previous[2]))),'condition/native ordering collision');
    previous=key;
    if(condition){emitted++;check(!(nativeJump&&e.kind==='condition_blast_jump'),'duplicate native/condition jump family');}
  }
  check((summary.counts.emitted_rises??0)===emitted,'condition emitted count mismatch');
  return true;
}

/** Private source proof is validated and stored separately; no proof fields enter screenplay DTOs. */
export function conditionSource(event,demo,digest) {
  if(!isConditionKind(event.kind))return null;
  const e=event.evidence;
  check(exact(e,['policy_sha256','native_message_ordinal','entity_index','serial_number','identity_epoch','previous_tick','interval_per_tick']),'invalid condition evidence fields');
  check(e.policy_sha256===conditionPolicySha256&&integer(e.native_message_ordinal,1,5000000)&&integer(e.entity_index,1,256)&&integer(e.serial_number,0,1023)&&integer(e.identity_epoch,1,Number.MAX_SAFE_INTEGER),'invalid condition source evidence');
  check(integer(event.demo_tick,1,4294967295)&&integer(e.previous_tick,0,event.demo_tick-1)&&Number.isFinite(e.interval_per_tick)&&e.interval_per_tick>=0.001&&e.interval_per_tick<=0.1&&(event.demo_tick-e.previous_tick)*e.interval_per_tick<=1,'invalid condition observation bracket');
  check(event.time_basis==='server_info_interval_per_tick'&&event.demo_time_ms===Math.round(event.demo_tick*e.interval_per_tick*1000),'invalid condition clock');
  check(event.actor?.identity_status==='corroborated'&&nullish(event.actor.handle)&&nullish(event.target)&&event.actor_is_world===false&&Array.isArray(event.participants)&&event.participants.length===0,'invalid condition subject');
  for(const key of ['team','player_class','actor_context_basis','location','callout','callout_basis','environment','headshot','assist_status','target_status','object_type'])check(nullish(event[key]),'condition event cannot assert cause or context');
  const id=createHash('sha256').update(`${demo}:${e.native_message_ordinal}:${e.entity_index}:${e.serial_number}:${event.kind}:condition_rise_v1`).digest('hex');
  check(event.event_id===id,'condition event ID mismatch');
  return {event_id:digest+'_'+id,kind:event.kind,policy_sha256:conditionPolicySha256,native_message_ordinal:e.native_message_ordinal,entity_index:e.entity_index,serial_number:e.serial_number,identity_epoch:e.identity_epoch,previous_tick:e.previous_tick,current_tick:event.demo_tick,subject_steam_id:event.actor.steam_id,interval_per_tick:e.interval_per_tick};
}

export async function approveConditionPublisher(db,parserRevision) {
  const ready=await db.query("SELECT to_regclass('catalog.gameplay_condition_sources') IS NOT NULL AND to_regclass('catalog.condition_extractors') IS NOT NULL AND to_regclass('catalog.gameplay_condition_revisions') IS NOT NULL AND to_regclass('catalog.gameplay_event_order') IS NOT NULL AND to_regclass('serve.gameplay_event_order') IS NOT NULL AS ready");
  check(ready.rows[0]?.ready,'condition migration required');
  const allowed=await db.query('SELECT 1 FROM catalog.condition_extractors WHERE parser_revision=$1 AND policy_sha256=$2 AND enabled FOR SHARE',[parserRevision,conditionPolicySha256]);
  check(allowed.rowCount===1,'condition producer database pin not approved');
}
export async function insertConditionSources(db,revision,sources) {
  await db.query(`INSERT INTO catalog.gameplay_condition_sources(gameplay_revision_id,event_id,kind,policy_sha256,native_message_ordinal,entity_index,serial_number,identity_epoch,previous_tick,current_tick,subject_steam_id,interval_per_tick)
    SELECT $1,s.* FROM jsonb_to_recordset($2::jsonb) AS s(event_id text,kind text,policy_sha256 text,native_message_ordinal integer,entity_index integer,serial_number integer,identity_epoch bigint,previous_tick bigint,current_tick bigint,subject_steam_id text,interval_per_tick double precision)`,[revision,JSON.stringify(sources)]);
}

export async function insertConditionOrdering(db,revision,rows) {
  await db.query('INSERT INTO catalog.gameplay_condition_revisions(gameplay_revision_id,policy_sha256) VALUES($1,$2)',[revision,conditionPolicySha256]);
  await db.query(`INSERT INTO catalog.gameplay_event_order(gameplay_revision_id,event_id,order_numerator) SELECT $1,o.* FROM jsonb_to_recordset($2::jsonb) AS o(event_id text,order_numerator bigint)`,[revision,JSON.stringify(rows)]);
}

// Require the current seal migration for each newly inserted revision.
export async function finalizeConditionRevision(db,revision) {
  const {rows:[state]}=await db.query(`SELECT EXISTS (SELECT FROM catalog.migrations WHERE version=16) AS installed,
    to_regprocedure('catalog.seal_condition_revision(bigint)') IS NOT NULL AS callable`);
  check(state?.installed===true && state.callable===true,'incomplete condition seal migration');
  await db.query('SELECT catalog.seal_condition_revision($1)',[revision]);
}
