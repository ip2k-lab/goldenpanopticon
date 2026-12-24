// Separate reviewed adapter packet; native audit files are not accepted here.
import {readFile, stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import pg from 'pg';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {descriptors,descriptorByHash,registrySha256} from './player-event-registry.mjs';

const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const keys = (o, allowed) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => allowed.includes(k));
const text = (v, max) => typeof v === 'string' && Buffer.byteLength(v,'utf8') > 0 && Buffer.byteLength(v,'utf8') <= max && !/[\u0000-\u001f\u007f]/u.test(v);
const steam = v => typeof v === 'string' && /^[1-9][0-9]{16}$/.test(v) && BigInt(v) >= 76561197960265729n && BigInt(v) <= 76561202255233023n;
export const playerEventId = (demo, ordinal, descriptor) => createHash('sha256').update(`${demo}:${ordinal}:player_event_v1:${descriptor}`).digest('hex');

// Pins come from trusted archive/build receipts, never from this packet.
export function preparePlayerEvents(packet, digest, {expectedDemoSha256,expectedExtractorSha256}={}) {
  if (!hash(expectedDemoSha256) || !hash(expectedExtractorSha256)) throw Error('independent source and extractor SHA256 pins required');
  if (!hash(digest) || !keys(packet,['schema_version','source','census','events']) || packet.schema_version !== 1 ||
      !keys(packet.source,['sha256','generation','extractor_revision','completeness','last_certain_tick']) || !hash(packet.source.sha256) ||
      !(packet.source.completeness === 'complete' && packet.source.last_certain_tick === null ||
        packet.source.completeness === 'truncated' && Number.isInteger(packet.source.last_certain_tick) && packet.source.last_certain_tick >= 0 && packet.source.last_certain_tick <= 4294967295) ||
      !integer(packet.source.generation) || !packet.source.generation || !text(packet.source.extractor_revision,200) ||
      !Array.isArray(packet.census) || packet.census.length > 4096 || !Array.isArray(packet.events) || packet.events.length > 100000) throw Error('invalid player-event packet');
  if (packet.source.sha256 !== expectedDemoSha256 || packet.source.extractor_revision !== 'sha256:'+expectedExtractorSha256) throw Error('player-event source or extractor pin mismatch');
  const censusByHash = new Map();
  const census = packet.census.map(c => {
    if (!keys(c,['descriptor_sha256','native_name','observed_count','unresolved_count']) || !hash(c.descriptor_sha256) || censusByHash.has(c.descriptor_sha256) || !text(c.native_name,128) || !integer(c.observed_count) || !integer(c.unresolved_count) || c.unresolved_count > c.observed_count) throw Error('invalid player-event census');
    censusByHash.set(c.descriptor_sha256,c); return {...c};
  });
  const ids = new Set(), emitted = new Map(); let last = 0;
  const events = packet.events.map(e => {
    if (!keys(e,['event_id','source_ordinal','descriptor_sha256','demo_tick','demo_time_ms','time_basis','participants_complete','participants']) ||
        !hash(e.event_id) || ids.has(e.event_id) || !integer(e.source_ordinal) || e.source_ordinal <= last || e.source_ordinal > 5000000 || !censusByHash.has(e.descriptor_sha256) || e.participants_complete !== true ||
        !integer(e.demo_tick) || e.demo_tick > 4294967295 || !integer(e.demo_time_ms) ||
        !['server_info_interval_per_tick','header_duration_over_ticks_estimate'].includes(e.time_basis) ||
        !Array.isArray(e.participants) || !e.participants.length || e.participants.length > 64) throw Error('invalid player event');
    const mapping=descriptorByHash.get(e.descriptor_sha256);
    if (!mapping || mapping.native_name !== censusByHash.get(e.descriptor_sha256).native_name) throw Error('unregistered player-event descriptor');
    if (e.event_id !== playerEventId(expectedDemoSha256,e.source_ordinal,e.descriptor_sha256)) throw Error('invalid stable player-event ID');
    if (e.participants.length !== mapping.roles.length || e.participants.some((p,i)=>p?.role !== mapping.roles[i].role)) throw Error('incomplete player-event roles');
    const participants=e.participants.map(p => {
      if (!keys(p,['role','steam_id','identity_status']) || p.identity_status !== 'corroborated' || !steam(p.steam_id)) throw Error('invalid player-event participant');
      return {role:p.role,steam_id:p.steam_id,identity_status:p.identity_status};
    });
    ids.add(e.event_id); last=e.source_ordinal;
    emitted.set(e.descriptor_sha256,(emitted.get(e.descriptor_sha256)??0)+1);
    return {event_id:e.event_id,source_ordinal:e.source_ordinal,descriptor_sha256:e.descriptor_sha256,demo_tick:e.demo_tick,demo_time_ms:e.demo_time_ms,time_basis:e.time_basis,participants};
  });
  if (census.some(c=>descriptorByHash.has(c.descriptor_sha256) && c.observed_count-c.unresolved_count !== (emitted.get(c.descriptor_sha256)??0))) throw Error('player-event census accounting mismatch');
  return {census,events,completeness:packet.source.completeness,lastCertainTick:packet.source.last_certain_tick,generation:packet.source.generation,extractorRevision:packet.source.extractor_revision,extractorSha256:expectedExtractorSha256,registrySha256};
}

export async function publishPlayerEvents({packetPath,databaseUrl,retentionDays=30,expectedDemoSha256,expectedExtractorSha256}) {
  if (!packetPath || !databaseUrl || !Number.isFinite(retentionDays) || retentionDays<=0) throw Error('packet, database URL and positive retention required');
  if ((await stat(packetPath)).size > 32*1024*1024) throw Error('player-event packet too large');
  const raw=await readFile(packetPath), digest=createHash('sha256').update(raw).digest('hex'), packet=JSON.parse(raw);
  const prepared=preparePlayerEvents(packet,digest,{expectedDemoSha256,expectedExtractorSha256});
  const db=new pg.Client({connectionString:databaseUrl}); await db.connect();
  try {
    await db.query('BEGIN'); await db.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    const speech=await db.query('SELECT revision_id,manifest FROM catalog.revisions WHERE demo_id=$1 AND valid_to IS NULL',[expectedDemoSha256]);
    if (!speech.rowCount) throw Error('player-event demo has no current catalog revision');
    const manifest=speech.rows[0].manifest;
    if (manifest?.source?.sha256!==expectedDemoSha256) throw Error('player-event speech source pin mismatch');
    const listing=manifest.source.session_at;
    const listingMs=typeof listing==='string' && /(?:Z|[+-]\d\d:\d\d)$/.test(listing) ? Date.parse(listing) : NaN;
    const recordedAt=Number.isFinite(listingMs)?new Date(listingMs).toISOString():null;
    const policy=await db.query('SELECT p.*,d.reviewed,(d.native_name=p.native_name AND d.roles=p.roles) AS intact FROM catalog.player_event_registry p LEFT JOIN catalog.player_event_descriptors d USING(descriptor_sha256)');
    if (policy.rows.length !== descriptors.length || policy.rows.some(p=>{
      const expected=descriptorByHash.get(p.descriptor_sha256);
      return !expected || p.registry_sha256!==registrySha256 || p.native_name!==expected.native_name || JSON.stringify(p.roles)!==JSON.stringify(expected.roles.map(r=>r.role));
    })) throw Error('player-event SQL registry pin mismatch');
    const accepted=new Set(policy.rows.filter(p=>p.reviewed && p.intact).map(p=>p.descriptor_sha256));
    if (prepared.events.some(e=>!accepted.has(e.descriptor_sha256))) throw Error('revoked player-event descriptor');
    const current=await db.query('SELECT digest,generation,speech_revision_id FROM catalog.player_event_revisions WHERE demo_id=$1 AND valid_to IS NULL',[expectedDemoSha256]);
    if (current.rowCount) {
      const p=current.rows[0];
      if (BigInt(prepared.generation)<BigInt(p.generation) || (BigInt(prepared.generation)===BigInt(p.generation) && digest!==p.digest)) throw Error('stale or conflicting player-event generation');
      if (digest===p.digest && String(speech.rows[0].revision_id)===String(p.speech_revision_id)) { await db.query('COMMIT'); return {unchanged:true}; }
    }
    await db.query("UPDATE catalog.snapshots SET expires_at=now()+$1 * interval '1 day' WHERE expires_at IS NULL",[retentionDays]);
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('UPDATE catalog.player_event_revisions SET valid_to=$1 WHERE demo_id=$2 AND valid_to IS NULL',[sid,expectedDemoSha256]);
    const rid=(await db.query('INSERT INTO catalog.player_event_revisions(demo_id,digest,generation,extractor_revision,extractor_sha256,registry_sha256,speech_revision_id,valid_from,recorded_at,recorded_at_basis,completeness,last_certain_tick) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING player_event_revision_id',[expectedDemoSha256,digest,prepared.generation,prepared.extractorRevision,prepared.extractorSha256,registrySha256,speech.rows[0].revision_id,sid,recordedAt,recordedAt?'source.session_at_listing':null,prepared.completeness,prepared.lastCertainTick])).rows[0].player_event_revision_id;
    await db.query('INSERT INTO catalog.player_event_census SELECT $1,c.* FROM jsonb_to_recordset($2::jsonb) AS c(descriptor_sha256 text,native_name text,observed_count bigint,unresolved_count bigint)',[rid,JSON.stringify(prepared.census)]);
    await db.query('INSERT INTO catalog.player_events SELECT $1,e.* FROM jsonb_to_recordset($2::jsonb) AS e(event_id text,source_ordinal integer,descriptor_sha256 text,demo_tick bigint,demo_time_ms bigint,time_basis text,participants jsonb)',[rid,JSON.stringify(prepared.events)]);
    await db.query('COMMIT'); return {snapshot_id:sid,events:prepared.events.length,census:prepared.census.length};
  } catch(e) { await db.query('ROLLBACK'); throw e; } finally { await db.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  publishPlayerEvents({packetPath:process.argv[2],databaseUrl:process.env.DATABASE_URL,expectedDemoSha256:process.env.EXPECTED_DEMO_SHA256,expectedExtractorSha256:process.env.EXPECTED_EXTRACTOR_SHA256}).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
