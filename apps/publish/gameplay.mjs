import {readFile, stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import pg from 'pg';
import {gameplayFinality} from './gameplay-finality.mjs';
import {conditionEnvelope,conditionKinds,conditionSource,approveConditionPublisher,insertConditionSources,insertConditionOrdering,finalizeConditionRevision} from './gameplay-conditions.mjs';

import {checkpointLabel} from './checkpoint-label.mjs';

const kinds = new Set(['player_death','player_feign_death','player_team','player_spawn','player_changeclass','player_chargedeployed','teamplay_point_captured','teamplay_round_start','teamplay_round_win','rocket_jump','rocket_jump_landed','sticky_jump','sticky_jump_landed','object_destroyed','teamplay_capture_blocked',...conditionKinds]);
const identities = new Set(['corroborated','userinfo_only','unresolved','conflicting','unparseable']);
const steamId = /^[1-9][0-9]{16}$/;
function text(value, max = 200) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.length || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw Error('invalid gameplay text');
  return value;
}
function participant(value, allowRole = false) {
  if (value == null) return {steam_id:null,handle:null,identity_status:null};
  if (typeof value !== 'object' || Array.isArray(value) || !identities.has(value.identity_status)) throw Error('invalid gameplay participant');
  if (Object.keys(value).some(k => !['steam_id','identity_status','handle',...(allowRole ? ['role'] : [])].includes(k))) throw Error('unknown gameplay participant field');
  const id = value.steam_id ?? null;
  if (value.identity_status === 'corroborated') {
    if (typeof id !== 'string' || !steamId.test(id) || BigInt(id) < 76561197960265729n || BigInt(id) > 76561202255233023n) throw Error('invalid gameplay SteamID');
  } else if (id !== null) throw Error('unverified gameplay SteamID');
  return {steam_id:id,handle:text(value.handle),identity_status:value.identity_status};
}
function nullableInteger(value) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw Error('invalid gameplay timestamp');
  return value;
}
function clock(manifest, time) {
  if (time == null) return {round_number:null,round_time_ms:null,round_time_basis:null};
  const round = (manifest.round_intervals ?? []).find(r => Number.isFinite(r.start_ms) && Number.isFinite(r.end_ms) && ['round_active','round_start'].includes(r.start_kind) && time >= r.start_ms && time < r.end_ms);
  return {round_number:round?.ordinal??null,round_time_ms:round?Math.round(time-round.start_ms):null,round_time_basis:round?`round_intervals.${round.start_kind}`:null};
}
export function prepareGameplay(sidecar, digest, manifest, {conditionParserRevision} = {}) {
  if (![1,2].includes(sidecar.schema_version) || !/^[a-f0-9]{64}$/.test(sidecar.source?.sha256) || !Array.isArray(sidecar.events) || sidecar.events.length > 100000) throw Error('invalid gameplay sidecar');
  if (manifest?.source?.sha256 !== sidecar.source.sha256) throw Error('gameplay source does not match speech source');
  const conditions = conditionEnvelope(sidecar,conditionParserRevision);
  const finality = conditions ? gameplayFinality(sidecar.source,manifest) : null;
  const conditionSources=[];
  const generation = sidecar.source.generation;
  if (!Number.isSafeInteger(generation) || generation < 1) throw Error('invalid gameplay generation');
  const parserRevision = text(sidecar.source.parser_revision, 200);
  if (!parserRevision) throw Error('missing gameplay parser revision');
  const map = text(manifest.source?.map);
  if (sidecar.map != null && sidecar.map !== map) throw Error('gameplay map mismatch');
  if (map !== null && !/^[A-Za-z0-9_-]+$/.test(map)) throw Error('invalid gameplay map');
  const listing = manifest.source?.session_at;
  const listingMs = typeof listing === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(listing) ? Date.parse(listing) : NaN;
  const recorded = Number.isFinite(listingMs) ? new Date(listingMs).toISOString() : null;
  const seen = new Set();
  let last = -1;
  const events = sidecar.events.map(e => {
    if (!e || !/^[a-f0-9]{64}$/.test(e.event_id) || seen.has(e.event_id) || !Number.isSafeInteger(e.source_ordinal) || e.source_ordinal <= last || !kinds.has(e.kind)) throw Error('invalid gameplay event');
    const allowedFields = new Set(['event_id','ordinal','source_ordinal','kind','demo_tick','demo_time_ms','time_basis','actor','target','actor_is_world','participants','assist_status','team','player_class','actor_context_basis','location','callout','callout_basis','environment','headshot','evidence','target_status','object_type','death_flags_known','kill_detail','weapon_log_classname','weapon_icon','weapon_def_index','capture_participant_status','capture_participant_reason']);
    if (Object.keys(e).some(k => !allowedFields.has(k))) throw Error('unknown gameplay event field');
    if (conditions) { const source=conditionSource(e,sidecar.source.sha256,digest); if(source)conditionSources.push(source); }
    const death = ['player_death','player_feign_death','object_destroyed'].includes(e.kind);
    const actionWithTarget = ['object_destroyed','teamplay_capture_blocked'].includes(e.kind);
    const targetStatus = e.target_status ?? null;
    if (actionWithTarget ? !['none','present','unknown'].includes(targetStatus) : targetStatus !== null) throw Error('missing or invalid gameplay target status');
    const objectType = e.object_type ?? null;
    if (objectType !== null && (e.kind !== 'object_destroyed' || !['dispenser','teleporter','sentrygun','sapper'].includes(objectType))) throw Error('invalid gameplay object type');
    const assistStatus = e.assist_status ?? null;
    if (death ? !['none','present','unknown'].includes(assistStatus) : assistStatus !== null) throw Error('missing or invalid gameplay assist status');
    const capture = e.kind === 'teamplay_point_captured';
    const captureStatus = e.capture_participant_status ?? null;
    const captureReason = e.capture_participant_reason ?? null;
    const reasons = ['capture_list_missing_or_invalid','capture_list_invalid','capture_list_saturated','capture_participant_unresolved','capture_wire_malformed','capture_wire_witness_mismatch','native_capture_list_complete'];
    if (capture ? (!['complete','unknown'].includes(captureStatus) || !reasons.includes(captureReason)) : (captureStatus !== null || captureReason !== null)) throw Error('invalid capture completeness');
    const participants = e.participants ?? [];
    if (!Array.isArray(participants) || participants.length > (capture ? 8 : 1) || (participants.length && !capture && !['player_death','player_feign_death','object_destroyed'].includes(e.kind))) throw Error('invalid gameplay participants');
    if (death && ((assistStatus === 'present') !== (participants.length === 1))) throw Error('inconsistent gameplay assist status');
    const extra = participants.map(p => {
      if (!p || p.role !== (capture ? 'capper' : 'assist')) throw Error('invalid gameplay participant role');
      const identity = participant(p, true);
      if (!identity.identity_status || (capture && !['corroborated','unresolved'].includes(identity.identity_status))) throw Error('missing gameplay participant identity');
      return {role:p.role,...identity};
    });
    if (capture && ((captureStatus === 'complete') !== (captureReason === 'native_capture_list_complete') ||
      (captureStatus === 'complete' && (extra.length < 1 || extra.length > 7 || extra.some(p => p.identity_status !== 'corroborated') || new Set(extra.map(p => p.steam_id)).size !== extra.length)) ||
      (captureReason === 'capture_list_saturated' && extra.length !== 8) ||
      (captureReason === 'capture_participant_unresolved' && (!extra.length || extra.length >= 8 || !extra.some(p => p.identity_status !== 'corroborated'))) ||
      (['capture_list_invalid','capture_list_missing_or_invalid','capture_wire_malformed'].includes(captureReason) && extra.length !== 0))) throw Error('inconsistent capture completeness');
    const environment = e.environment ?? null;
    if (environment !== null && (!environment || !['INT','EXT'].includes(environment.value) || !['actor_bsp_geometry','actor_soundscape'].includes(environment.basis) || typeof environment.confidence !== 'number' || !Number.isFinite(environment.confidence) || environment.confidence < 0 || environment.confidence > 1)) throw Error('invalid gameplay environment');
    if (e.headshot != null && (e.headshot !== true || !['player_death','player_feign_death'].includes(e.kind))) throw Error('invalid gameplay headshot');
    const deathCallback = ['player_death','player_feign_death'].includes(e.kind);
    const flagsKnown = e.death_flags_known ?? null, killDetail = e.kill_detail ?? null;
    if ((flagsKnown !== null && (typeof flagsKnown !== 'boolean' || !deathCallback)) ||
        (killDetail !== null && (!deathCallback || !['headshot','backstab'].includes(killDetail)))) throw Error('invalid gameplay combat provenance');
    const weaponLogClassname = e.weapon_log_classname ?? null, weaponIcon = e.weapon_icon ?? null, weaponDefIndex = e.weapon_def_index ?? null;
    for (const value of [weaponLogClassname, weaponIcon]) {
      if (value !== null && (!deathCallback || typeof value !== 'string' || !/^[A-Za-z0-9_]{1,96}$/.test(value))) throw Error('invalid gameplay weapon descriptor');
    }
    if (weaponDefIndex !== null && (!deathCallback || !Number.isInteger(weaponDefIndex) || weaponDefIndex < 0 || weaponDefIndex > 65534)) throw Error('invalid gameplay weapon descriptor');
    seen.add(e.event_id); last = e.source_ordinal;
    const demoTime = nullableInteger(e.demo_time_ms), tick = nullableInteger(e.demo_tick);
    const actor = participant(e.actor), target = participant(e.target);
    const world = e.actor_is_world === true;
    if (e.actor_is_world != null && typeof e.actor_is_world !== 'boolean') throw Error('invalid gameplay world actor');
    if (actionWithTarget) {
      if (!actor.identity_status || world || ((targetStatus === 'present') !== (target.identity_status !== null))) throw Error('invalid gameplay action roles');
    } else if (['player_death','player_feign_death'].includes(e.kind)) {
      if (!target.identity_status || (world ? actor.identity_status !== null : actor.identity_status === null)) throw Error('missing gameplay death participant');
    } else if (['player_team','player_spawn','player_changeclass','player_chargedeployed','rocket_jump','rocket_jump_landed','sticky_jump','sticky_jump_landed',...conditionKinds].includes(e.kind)) {
      if (!actor.identity_status || world || target.identity_status !== null) throw Error('missing gameplay actor');
    } else if (world || actor.identity_status !== null || target.identity_status !== null) throw Error('invalid global gameplay event');
    const basis = text(e.time_basis);
    if ((demoTime === null) !== (basis === null) || (basis !== null && !['server_info_interval_per_tick','header_duration_over_ticks_estimate'].includes(basis))) throw Error('invalid gameplay time basis');
    const location = e.location;
    if ((location != null || environment != null) && !actor.identity_status) throw Error('gameplay context requires actor');
    if (location != null && (typeof location !== 'object' || Array.isArray(location) || !['x','y','z'].every(k => typeof location[k] === 'number' && Number.isFinite(location[k]) && Math.abs(location[k]) <= 1000000))) throw Error('invalid gameplay location');
    if (location != null) {
      const interval = manifest.source?.interval_per_tick;
      if (location.basis !== 'player_entity_sendprops' || tick === null ||
          !Number.isSafeInteger(location.xy_tick) || !Number.isSafeInteger(location.z_tick) ||
          location.xy_tick < 0 || location.z_tick < 0 || location.xy_tick > tick || location.z_tick > tick ||
          !Number.isFinite(interval) || interval <= 0 ||
          (tick - location.xy_tick) * interval > 1 || (tick - location.z_tick) * interval > 1) throw Error('unverified gameplay location');
    }
    // Geography requires explicit evidence; never expose an unverified label.
    if (e.callout != null || e.callout_basis != null) throw Error('gameplay callout mapping not verified');
    const callout = null, calloutBasis = null;
    const team = e.team ?? null, playerClass = e.player_class ?? null;
    if (team !== null && !['red','blue','spectator','unassigned'].includes(team)) throw Error('invalid gameplay team');
    if (playerClass !== null && !['scout','soldier','pyro','demoman','heavy','engineer','medic','sniper','spy'].includes(playerClass)) throw Error('invalid gameplay class');
    const contextBasis = e.actor_context_basis ?? null;
    if (e.kind.startsWith('teamplay_') && e.kind !== 'teamplay_capture_blocked' && (location != null || playerClass !== null || (contextBasis !== null && contextBasis !== 'game_event') || environment !== null)) throw Error('global gameplay actor context');
    if (contextBasis !== null && !['game_event','userinfo','entity_property','consecutive_spawn_events'].includes(contextBasis)) throw Error('invalid gameplay context basis');
    if (contextBasis === 'consecutive_spawn_events' && (e.kind !== 'player_spawn' ||
        actor.identity_status !== 'corroborated' || actor.steam_id === null ||
        !['red','blue'].includes(team) || playerClass === null || demoTime === null || tick === null)) {
      throw Error('invalid consecutive spawn context');
    }
    if ((team !== null || playerClass !== null) && contextBasis === null) throw Error('missing gameplay context basis');
    const evidence = e.evidence;
    const objectiveName = conditions && ['teamplay_point_captured','teamplay_capture_blocked'].includes(e.kind) &&
      evidence?.event === e.kind && evidence.point_name_basis === 'game_event_descriptor' && Number.isInteger(evidence.point_index) &&
      evidence.point_index >= 0 && evidence.point_index <= 255 ? checkpointLabel(evidence.point_name) : null;
    return {objective_name:objectiveName,event_id:digest+'_'+e.event_id,source_ordinal:e.source_ordinal,kind:e.kind,demo_time_ms:demoTime,demo_tick:tick,time_basis:basis,...clock(manifest,demoTime),recorded_at:recorded,recorded_at_basis:recorded?'source.session_at_listing':null,map,actor_steam_id:actor.steam_id,actor_handle:actor.handle,actor_identity_status:actor.identity_status,target_steam_id:target.steam_id,target_handle:target.handle,target_identity_status:target.identity_status,team,player_class:playerClass,actor_context_basis:contextBasis,x:location?.x??null,y:location?.y??null,z:location?.z??null,callout,callout_basis:calloutBasis,location_basis:location?.basis??null,location_xy_tick:location?.xy_tick??null,location_z_tick:location?.z_tick??null,actor_is_world:world,participants:extra,environment_value:environment?.value??null,environment_basis:environment?.basis??null,environment_confidence:environment?.confidence??null,headshot:e.headshot??null,assist_status:assistStatus,target_status:targetStatus,object_type:objectType,kill_detail:killDetail,death_flags_known:flagsKnown,weapon_log_classname:weaponLogClassname,weapon_icon:weaponIcon,weapon_def_index:weaponDefIndex,capture_participant_status:captureStatus,capture_participant_reason:captureReason};
  });
  return {parserRevision,generation,events,...(conditions?{finality,conditionSources,eventOrder:sidecar.event_order.map(o=>({event_id:digest+'_'+o.event_id,order_numerator:o.order_numerator}))}: {})};
}

export async function publishGameplay({sidecarPath,databaseUrl,retentionDays=30,conditionParserRevision}) {
  if (!databaseUrl || !sidecarPath || !Number.isFinite(retentionDays) || retentionDays <= 0) throw Error('database URL, sidecar and positive retention required');
  if ((await stat(sidecarPath)).size > 32*1024*1024) throw Error('gameplay sidecar too large');
  const raw = await readFile(sidecarPath);
  const digest = createHash('sha256').update(raw).digest('hex');
  const sidecar = JSON.parse(raw);
  if (!/^[a-f0-9]{64}$/.test(sidecar.source?.sha256)) throw Error('invalid gameplay source');
  const db = new pg.Client({connectionString:databaseUrl}); await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    const speech = await db.query('SELECT revision_id,manifest FROM catalog.revisions WHERE demo_id=$1 AND valid_to IS NULL FOR SHARE',[sidecar.source.sha256]);
    if (!speech.rowCount) throw Error('gameplay demo has no current catalog revision');
    const prepared = prepareGameplay(sidecar,digest,speech.rows[0].manifest,{conditionParserRevision});
    if(prepared.conditionSources)await approveConditionPublisher(db,prepared.parserRevision);
    const current = await db.query('SELECT digest,generation,speech_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL',[sidecar.source.sha256]);
    if (current.rowCount) {
      const previous = current.rows[0];
      if (prepared.generation < Number(previous.generation) || (prepared.generation === Number(previous.generation) && digest !== previous.digest)) throw Error('stale or conflicting gameplay generation');
      if (digest === previous.digest && String(speech.rows[0].revision_id) === String(previous.speech_revision_id)) {
        await db.query('COMMIT'); return {unchanged:true};
      }
    }
    await db.query("UPDATE catalog.snapshots SET expires_at=now()+$1 * interval '1 day' WHERE expires_at IS NULL",[retentionDays]);
    const sid = (await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('UPDATE catalog.gameplay_revisions SET valid_to=$1 WHERE demo_id=$2 AND valid_to IS NULL',[sid,sidecar.source.sha256]);
    const rid = (await db.query('INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id,completeness,last_certain_tick) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING gameplay_revision_id',[sidecar.source.sha256,digest,sid,prepared.parserRevision,prepared.generation,speech.rows[0].revision_id,prepared.finality?.completeness??null,prepared.finality?.last_certain_tick??null])).rows[0].gameplay_revision_id;
    const cols = 'event_id text,source_ordinal integer,kind text,demo_time_ms bigint,demo_tick bigint,time_basis text,round_number integer,round_time_ms bigint,round_time_basis text,recorded_at timestamptz,recorded_at_basis text,map text,actor_steam_id text,actor_handle text,actor_identity_status text,target_steam_id text,target_handle text,target_identity_status text,team text,player_class text,actor_context_basis text,x double precision,y double precision,z double precision,callout text,callout_basis text,location_basis text,location_xy_tick bigint,location_z_tick bigint,actor_is_world boolean,participants jsonb,environment_value text,environment_basis text,environment_confidence double precision,headshot boolean,assist_status text,target_status text,object_type text,kill_detail text,death_flags_known boolean,weapon_log_classname text,weapon_icon text,weapon_def_index integer,objective_name text,capture_participant_status text,capture_participant_reason text';
    await db.query(`INSERT INTO catalog.gameplay_events SELECT $1, e.* FROM jsonb_to_recordset($2::jsonb) AS e(${cols})`,[rid,JSON.stringify(prepared.events)]);
    if(prepared.conditionSources){await insertConditionOrdering(db,rid,prepared.eventOrder);await insertConditionSources(db,rid,prepared.conditionSources);await finalizeConditionRevision(db,rid);}
    await db.query('COMMIT'); return {snapshot_id:sid,events:prepared.events.length};
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { await db.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  publishGameplay({sidecarPath:process.argv[2],databaseUrl:process.env.DATABASE_URL,conditionParserRevision:process.env.GAMEPLAY_CONDITION_PARSER_SHA256}).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
