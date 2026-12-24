
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import pg from 'pg';
import {checkpointLabel} from './checkpoint-label.mjs';
import {prepareGameplay} from './gameplay.mjs';
import {approveConditionPublisher,conditionPolicySha256} from './gameplay-conditions.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = (v,n=64) => typeof v === 'string' && new RegExp(`^[a-f0-9]{${n}}$`).test(v);
const integer = (v,min=0,max=Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v>=min && v<=max;
const finite = (v,min,max) => typeof v==='number' && Number.isFinite(v) && v>=min && v<=max;
function requireThat(ok) { if (!ok) throw Error('invalid or mismatched map context'); }
function fields(v, allowed) {
  requireThat(v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).every(k=>allowed.includes(k)));
}
const unknowns = new Set(['location_missing','location_basis_unsupported','location_invalid','location_future','location_stale','map_name_mismatch','map_hash_missing','map_observations_ambiguous','asset_index_missing','asset_missing','asset_receipt_mismatch','map_hash_mismatch','outside_or_solid','skybox_area','no_nearby_world_floor','ambiguous_geometry']);
const rules = new Set(['direct_overhead_sky','roof_and_eight_blocked_diagonals','covered_open_sides','roof_with_limited_sky_openings']);

// Read once into bounded immutable memory; never persist private inputs in scratch.
export async function boundedRead(file, limit=64*1024*1024) {
  const {open} = await import('node:fs/promises');
  const handle=await open(file,'r');
  try {
    requireThat((await handle.stat()).isFile());
    const chunks=[]; let size=0;
    for (;;) {
      const chunk=Buffer.alloc(Math.min(65536,limit+1-size));
      const {bytesRead}=await handle.read(chunk,0,chunk.length,null);
      if (!bytesRead) break;
      size+=bytesRead; requireThat(size<=limit); chunks.push(chunk.subarray(0,bytesRead));
    }
    return Buffer.concat(chunks);
  } finally {await handle.close();}
}

export function prepareMapContext(sidecar, gameplayBytes, manifestBytes, {conditionParserRevision} = {}) {
  fields(sidecar,['schema_version','method_revision','source','asset','events','summary']);
  requireThat(sidecar.schema_version===1 && sidecar.method_revision==='bsp-world-rays-v1');
  fields(sidecar.source,['sha256','gameplay_generation','gameplay_sha256','manifest_sha256']);
  const gameplay=JSON.parse(gameplayBytes),manifest=JSON.parse(manifestBytes);
  const digest=hash(gameplayBytes);
  // Apply the same native gameplay contract before accepting any enrichment.
  prepareGameplay(gameplay,digest,manifest,{conditionParserRevision});
  requireThat(hex(sidecar.source.sha256) && sidecar.source.sha256===gameplay.source.sha256 && sidecar.source.sha256===manifest.source?.sha256 &&
    sidecar.source.gameplay_generation===gameplay.source.generation && sidecar.source.gameplay_sha256===digest && sidecar.source.manifest_sha256===hash(manifestBytes));
  requireThat(Array.isArray(sidecar.events) && sidecar.events.length===gameplay.events.length);
  const asset=sidecar.asset;
  if (asset!==null) {
    fields(asset,['map','bsp_sha256','bsp_version','map_revision','map_hash_hex','map_hash_algorithm','asset_match','entity_lump_sha256','entity_lump_authenticated','bytes','warnings']);
    requireThat(asset.map===gameplay.map && asset.map===manifest.source.map && hex(asset.bsp_sha256) && asset.bsp_version===20 && integer(asset.map_revision,0,2147483647) &&
      hex(asset.map_hash_hex,32) && asset.map_hash_hex!=='0'.repeat(32) && asset.map_hash_algorithm==='source_lumps_1_63_md5_empirical' && asset.asset_match==='geometry_hash_match' && hex(asset.entity_lump_sha256) && asset.entity_lump_authenticated===false);
    requireThat(Array.isArray(gameplay.map_observations) && gameplay.map_observations.length>0 && gameplay.map_observations.every(o=>o.map===asset.map && o.map_hash_basis==='server_info_opaque_16_bytes' && o.map_hash_hex===asset.map_hash_hex));
  }
  const rows=sidecar.events.map((row,i)=>{
    fields(row,['event_id','demo_tick','location','environment','landmark','evidence']);
    const event=gameplay.events[i];
    requireThat(row.event_id===event.event_id && row.demo_tick===event.demo_tick && isDeepStrictEqual(row.location??null,event.location??null));
    fields(row.evidence,['status','rule','sky_rays','blocked_rays','missing_rays','floor_distance_units','eye_height_units','trace_scope']);
    const ev=row.evidence, environment=row.environment, landmark=row.landmark;
    if (environment===null) {
      requireThat(unknowns.has(ev.status) && landmark===null && (ev.rule===undefined));
      return null; // Typed abstention never creates a guessed location.
    }
    requireThat(asset!==null && ev.status==='estimated' && rules.has(ev.rule) && ev.trace_scope==='static_world_brushes' && ev.eye_height_units===48 && finite(ev.floor_distance_units,0,304) &&
      ['sky_rays','blocked_rays','missing_rays'].every(k=>integer(ev[k],0,9)) && ev.sky_rays+ev.blocked_rays+ev.missing_rays===9);
    fields(environment,['value','basis','confidence']);
    requireThat(environment.basis==='actor_bsp_geometry');
    const expected={direct_overhead_sky:['EXT',0.85],roof_and_eight_blocked_diagonals:['INT',0.75],covered_open_sides:['EXT',0.60],roof_with_limited_sky_openings:['INT',0.55]}[ev.rule];
    requireThat(environment.value===expected[0] && environment.confidence===expected[1]);
    requireThat(ev.rule!=='direct_overhead_sky' || ev.sky_rays>=1);
    requireThat(ev.rule!=='roof_and_eight_blocked_diagonals' || ev.blocked_rays===9);
    requireThat(ev.rule!=='covered_open_sides' || (ev.sky_rays>=4 && ev.blocked_rays>=1));
    requireThat(ev.rule!=='roof_with_limited_sky_openings' || (ev.sky_rays<=2 && ev.blocked_rays+ev.sky_rays===9));
    const loc=event.location, interval=manifest.source.interval_per_tick;
    requireThat(event.actor?.identity_status && event.actor_is_world!==true && loc?.basis==='player_entity_sendprops' && integer(event.demo_tick) &&
      ['x','y','z'].every(k=>finite(loc[k],-32768,32768)) && finite(interval,Number.MIN_VALUE,1) &&
      ['xy_tick','z_tick'].every(k=>integer(loc[k]) && loc[k]<=event.demo_tick && (event.demo_tick-loc[k])*interval<=1));
    if (landmark!==null) {
      fields(landmark,['kind','index','name','basis','distance_units','confidence','line_of_sight','entity_lump_authenticated']);
      requireThat(landmark.kind==='control_point' && integer(landmark.index,0,7) && landmark.basis==='actor_bsp_landmark' && finite(landmark.distance_units,0,384) && finite(landmark.confidence,0,0.55) && landmark.line_of_sight===true && landmark.entity_lump_authenticated===false);
    }
    return {event_id:digest+'_'+row.event_id,environment_value:environment.value,environment_confidence:environment.confidence,
      landmark_name:checkpointLabel(landmark?.name),landmark_index:landmark?.index??null,landmark_distance_units:landmark?.distance_units??null,landmark_confidence:landmark?.confidence??null,
      evidence_rule:ev.rule,sky_rays:ev.sky_rays,blocked_rays:ev.blocked_rays,missing_rays:ev.missing_rays,floor_distance_units:ev.floor_distance_units};
  }).filter(Boolean);
  return {demo:sidecar.source.sha256,gameplayDigest:digest,generation:sidecar.source.gameplay_generation,manifest,asset,rows,method:sidecar.method_revision};
}

export async function publishMapContext({sidecarPath,gameplayPath,manifestPath,databaseUrl,contextGeneration,retentionDays=30,conditionParserRevision}) {
  requireThat(databaseUrl && integer(contextGeneration,1) && finite(retentionDays,Number.MIN_VALUE,36500));
  const bytes=await boundedRead(sidecarPath), gameplay=await boundedRead(gameplayPath), manifest=await boundedRead(manifestPath);
  const prepared=prepareMapContext(JSON.parse(bytes),gameplay,manifest,{conditionParserRevision}), digest=hash(bytes);
  const source=JSON.parse(gameplay);
  const db=new pg.Client({connectionString:databaseUrl}); await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    const current=(await db.query(`SELECT g.gameplay_revision_id,g.generation,g.digest,r.manifest,r.demo_id AS speech_demo FROM catalog.gameplay_revisions g
      JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.valid_to IS NULL
      WHERE g.demo_id=$1 AND g.valid_to IS NULL`,[prepared.demo])).rows[0];
    requireThat(current && current.digest===prepared.gameplayDigest && Number(current.generation)===prepared.generation && isDeepStrictEqual(current.manifest,prepared.manifest));
    if (source.schema_version===2) {
      requireThat(current.speech_demo===prepared.demo);
      await approveConditionPublisher(db,conditionParserRevision);
      const bound=await db.query(`SELECT 1 FROM catalog.gameplay_revisions g
        JOIN catalog.gameplay_condition_revisions cr ON cr.gameplay_revision_id=g.gameplay_revision_id
        WHERE g.gameplay_revision_id=$1 AND g.parser_revision=$2 AND cr.policy_sha256=$3`,
        [current.gameplay_revision_id,conditionParserRevision,conditionPolicySha256]);
      requireThat(bound.rowCount===1);
    }
    const prior=(await db.query('SELECT digest,context_generation,gameplay_revision_id FROM catalog.map_context_revisions WHERE demo_id=$1 AND valid_to IS NULL',[prepared.demo])).rows[0];
    if (prior) {
      requireThat(contextGeneration>=Number(prior.context_generation) && (contextGeneration!==Number(prior.context_generation) || digest===prior.digest));
      if (digest===prior.digest && String(current.gameplay_revision_id)===String(prior.gameplay_revision_id)
          && contextGeneration===Number(prior.context_generation)) {
        await db.query('COMMIT'); return {unchanged:true};
      }
    }
    await db.query("UPDATE catalog.snapshots SET expires_at=now()+$1 * interval '1 day' WHERE expires_at IS NULL",[retentionDays]);
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('UPDATE catalog.map_context_revisions SET valid_to=$1 WHERE demo_id=$2 AND valid_to IS NULL',[sid,prepared.demo]);
    const a=prepared.asset;
    const rid=(await db.query(`INSERT INTO catalog.map_context_revisions(demo_id,digest,context_generation,gameplay_revision_id,valid_from,method_revision,manifest_sha256,bsp_sha256,map_hash_hex,entity_lump_sha256,bsp_version,map_revision)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING context_revision_id`,[prepared.demo,digest,contextGeneration,current.gameplay_revision_id,sid,prepared.method,hash(manifest),a?.bsp_sha256??null,a?.map_hash_hex??null,a?.entity_lump_sha256??null,a?.bsp_version??null,a?.map_revision??null])).rows[0].context_revision_id;
    await db.query(`INSERT INTO catalog.map_context_events SELECT $1,$2,e.* FROM jsonb_to_recordset($3::jsonb) AS e(event_id text,environment_value text,environment_confidence double precision,landmark_index integer,landmark_distance_units double precision,landmark_confidence double precision,evidence_rule text,sky_rays integer,blocked_rays integer,missing_rays integer,floor_distance_units double precision,landmark_name text)`,[rid,current.gameplay_revision_id,JSON.stringify(prepared.rows)]);
    await db.query('COMMIT'); return {snapshot_id:sid,events:prepared.rows.length};
  } catch(error) {await db.query('ROLLBACK');throw error;} finally {await db.end();}
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  publishMapContext({sidecarPath:process.argv[2],gameplayPath:process.argv[3],manifestPath:process.argv[4],contextGeneration:Number(process.argv[5]),databaseUrl:process.env.DATABASE_URL,conditionParserRevision:process.env.GAMEPLAY_CONDITION_PARSER_SHA256})
    .then(value=>console.log(JSON.stringify(value))).catch(()=>{console.error('map context import failed');process.exitCode=1;});
}
