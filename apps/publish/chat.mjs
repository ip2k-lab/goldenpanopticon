import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import pg from 'pg';
import {boundedRead} from './map-context.mjs';

const MAX_SIDECAR_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 100000;
const HEADER_FIELDS = ['schema_version', 'demo_sha256', 'parser_revision', 'generation', 'completeness', 'last_certain_tick', 'entries'];
const ENTRY_FIELDS = [
  'chat_id', 'source_ordinal', 'demo_tick', 'demo_time_ms', 'round_number',
  'round_time_ms', 'steam_id', 'handle', 'channel', 'is_dead', 'text',
];
const ENTRY_COLUMNS = `chat_id text, source_ordinal integer, demo_tick bigint,
  demo_time_ms bigint, round_number integer, round_time_ms bigint, steam_id text,
  handle text, channel text, is_dead boolean, text text, recorded_at timestamptz, map text`;

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const integer = (value, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= 0 && value <= max;

function check(condition) {
  // Do not include private inputs or database errors in public import receipts.
  if (!condition) throw Error('invalid or mismatched chat sidecar');
}

function fields(value, names) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key)));
}

function text(value, max, nullable = false) {
  if (nullable && value === null) return;
  check(typeof value === 'string' && value.length > 0 && value.length <= max);
  check(!/[\u0000-\u001f\u007f-\u009f]/u.test(value));
}

function numberOrNull(value, max = Number.MAX_SAFE_INTEGER) {
  check(value === null || integer(value, max));
}

function knownSender(value) {
  check(typeof value === 'string' && /^[1-9][0-9]{16}$/.test(value));
  check(BigInt(value) >= 76561197960265729n && BigInt(value) <= 76561202255233023n);
}

// Obtain pins from an independently verified dispatcher attestation and parser
// allowlist. Hashing the supplied file itself does not authenticate its producer.
export function verifyChatProvenance(raw, {expectedSidecarSha256, expectedParserRevision} = {}) {
  check(hex(expectedSidecarSha256) && hex(expectedParserRevision));
  check(hash(raw) === expectedSidecarSha256);
  const sidecar = JSON.parse(raw);
  check(sidecar?.parser_revision === expectedParserRevision);
  return sidecar;
}

export function prepareChat(sidecar, manifest) {
  fields(sidecar, HEADER_FIELDS);
  check(sidecar.schema_version === 1 && hex(sidecar.demo_sha256));
  check(sidecar.demo_sha256 === manifest.source?.sha256);
  check(integer(sidecar.generation) && sidecar.generation > 0);
  text(sidecar.parser_revision, 200);
  check(sidecar.completeness === 'complete' && sidecar.last_certain_tick === null ||
    sidecar.completeness === 'truncated' && Number.isInteger(sidecar.last_certain_tick) &&
    sidecar.last_certain_tick >= 0 && sidecar.last_certain_tick <= 4294967295);
  check(Array.isArray(sidecar.entries) && sidecar.entries.length <= MAX_ENTRIES);

  const map = manifest.source?.map ?? null;
  if (map !== null) {
    text(map, 200);
    check(/^[A-Za-z0-9_-]+$/.test(map));
  }
  const session = manifest.source?.session_at;
  const timestamp = typeof session === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(session)
    ? Date.parse(session) : NaN;
  const recorded = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;

  let lastOrdinal = -1;
  const ids = new Set();
  const rows = sidecar.entries.map(entry => {
    fields(entry, ENTRY_FIELDS);
    check(hex(entry.chat_id) && !ids.has(entry.chat_id));
    check(integer(entry.source_ordinal, 2147483647) && entry.source_ordinal > lastOrdinal);
    ids.add(entry.chat_id);
    lastOrdinal = entry.source_ordinal;
    numberOrNull(entry.demo_tick);
    numberOrNull(entry.demo_time_ms);
    numberOrNull(entry.round_number, 2147483647);
    numberOrNull(entry.round_time_ms);
    knownSender(entry.steam_id);
    text(entry.handle, 200, true);
    text(entry.text, 4096);
    // player_say does not attest an audience; preserve that as unknown.
    check(['global', 'team', 'unknown'].includes(entry.channel));
    check(entry.is_dead === null || typeof entry.is_dead === 'boolean');
    return {...entry, recorded_at: recorded, map};
  });
  return {rows, completeness: sidecar.completeness, lastCertainTick: sidecar.last_certain_tick, generation: sidecar.generation, parserRevision: sidecar.parser_revision};
}

export async function publishChat({
  sidecarPath, databaseUrl, expectedSidecarSha256, expectedParserRevision, retentionDays = 30,
}) {
  check(sidecarPath && databaseUrl && Number.isFinite(retentionDays) && retentionDays > 0);
  const raw = await boundedRead(sidecarPath, MAX_SIDECAR_BYTES);
  // Verify exact bytes before opening the database, including on no-op retries.
  const sidecar = verifyChatProvenance(raw, {expectedSidecarSha256, expectedParserRevision});
  const digest = expectedSidecarSha256;
  check(hex(sidecar.demo_sha256));
  const db = new pg.Client({connectionString: databaseUrl});
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    // An indexed manifest is sufficient; no voice clip is required.
    const speech = (await db.query(`
      SELECT revision_id,manifest FROM catalog.revisions
      WHERE demo_id=$1 AND valid_to IS NULL`, [sidecar.demo_sha256])).rows[0];
    check(speech);
    const prepared = prepareChat(sidecar, speech.manifest);
    const prior = (await db.query(`
      SELECT digest,generation,speech_revision_id FROM catalog.player_chat_revisions
      WHERE demo_id=$1 AND valid_to IS NULL`, [sidecar.demo_sha256])).rows[0];
    if (prior) {
      check(prepared.generation >= Number(prior.generation));
      check(prepared.generation !== Number(prior.generation) || digest === prior.digest);
      if (digest === prior.digest && String(speech.revision_id) === String(prior.speech_revision_id)) {
        await db.query('COMMIT');
        return {unchanged: true};
      }
    }
    await db.query(`
      UPDATE catalog.snapshots SET expires_at=now()+$1 * interval '1 day'
      WHERE expires_at IS NULL`, [retentionDays]);
    const sid = (await db.query(`
      INSERT INTO catalog.snapshots(expires_at) VALUES(NULL)
      RETURNING snapshot_id`)).rows[0].snapshot_id;
    await db.query(`
      UPDATE catalog.player_chat_revisions SET valid_to=$1
      WHERE demo_id=$2 AND valid_to IS NULL`, [sid, sidecar.demo_sha256]);
    const rid = (await db.query(`
      INSERT INTO catalog.player_chat_revisions
        (demo_id,digest,valid_from,parser_revision,generation,speech_revision_id,completeness,last_certain_tick)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING chat_revision_id`,
    [sidecar.demo_sha256, digest, sid, prepared.parserRevision, prepared.generation, speech.revision_id, prepared.completeness, prepared.lastCertainTick]
    )).rows[0].chat_revision_id;
    await db.query(`
      INSERT INTO catalog.player_chat_entries
        (chat_revision_id,chat_id,source_ordinal,demo_tick,demo_time_ms,round_number,
         round_time_ms,steam_id,handle,channel,is_dead,text,recorded_at,map)
      SELECT $1,e.* FROM jsonb_to_recordset($2::jsonb) AS e(${ENTRY_COLUMNS})`,
    [rid, JSON.stringify(prepared.rows)]);
    await db.query('COMMIT');
    return {snapshot_id: sid, entries: prepared.rows.length};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  publishChat({
    sidecarPath: process.argv[2],
    databaseUrl: process.env.DATABASE_URL,
    expectedSidecarSha256: process.env.TF2_CHAT_EXPECTED_SHA256,
    expectedParserRevision: process.env.TF2_CHAT_PARSER_REVISION,
  }).then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error('chat import failed');
    process.exitCode = 1;
  });
}
