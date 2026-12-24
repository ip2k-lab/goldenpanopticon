/** Experimental private store; no serving route registers it. */
import {createHash} from 'node:crypto';
import type {Pool} from 'pg';

export type PreparedVersion = {
  demoId: string; snapshot: string; snapshotExpires: string; epoch: string; contentAuthority: string;
};
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_STORE_BYTES = 256 * 1024 * 1024;
const MAX_ARTIFACTS = 128;

/** The version must be observed from authority, never supplied by a caller. */
export function preparedVersionKey(v: PreparedVersion): string {
  if (![v.demoId, v.snapshot, v.epoch, v.contentAuthority].every(x => typeof x === 'string' && x.length > 0 && x.length <= 4096)
      || !Number.isFinite(Date.parse(v.snapshotExpires))) throw new Error('Invalid prepared version');
  return createHash('sha256').update(JSON.stringify([1, v.demoId, v.snapshot, v.snapshotExpires, v.epoch, v.contentAuthority])).digest('hex');
}
function checkCanonical(value: unknown): void {
  if (Array.isArray(value)) { for (const v of value) checkCanonical(v); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (['token', 'audio_url', 'audio_path', 'previous', 'next'].includes(key)) throw new Error(`Forbidden canonical field: ${key}`);
    checkCanonical(child);
  }
}

/** The caller owns the authorization transaction and binds its observed version
 * to this lookup. This class neither establishes authority nor mints tickets. */
export class PreparedScreenplayStore {
  constructor(private readonly pool: Pool, private readonly limits = {
    artifactBytes:MAX_ARTIFACT_BYTES, storeBytes:MAX_STORE_BYTES, artifacts:MAX_ARTIFACTS,
  }) {}
  /** Explicit maintenance; the operator must schedule this during idle periods. */
  async pruneExpired(): Promise<number> {
    const result=await this.pool.query('DELETE FROM private_prepared_screenplays WHERE expires_at <= clock_timestamp()');
    return result.rowCount ?? 0;
  }
  async publish(version: PreparedVersion, document: unknown): Promise<boolean> {
    const key = preparedVersionKey(version);
    if (Date.parse(version.snapshotExpires) <= Date.now()) return false;
    checkCanonical(document);
    const body = Buffer.from(JSON.stringify(document));
    if (body.length > this.limits.artifactBytes) return false;
    const checksum = createHash('sha256').update(body).digest('hex');
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      // The transaction lock serializes quota accounting and publishing across
      // processes. A crash releases the lock and rolls back the incomplete row.
      await db.query("SELECT pg_advisory_xact_lock(hashtext('prepared-screenplay-cache-v1'))");
      await db.query('DELETE FROM private_prepared_screenplays WHERE expires_at <= clock_timestamp()');
      const usage = await db.query<{count: string; bytes: string}>('SELECT count(*)::text AS count, coalesce(sum(octet_length(body)),0)::text AS bytes FROM private_prepared_screenplays');
      const exists = await db.query('SELECT 1 FROM private_prepared_screenplays WHERE cache_key=$1', [key]);
      if (exists.rowCount || Number(usage.rows[0].count) >= this.limits.artifacts || Number(usage.rows[0].bytes) + body.length > this.limits.storeBytes) {
        // Reclamation remains committed even when this fill is declined.
        await db.query('COMMIT'); return false;
      }
      const result = await db.query(`INSERT INTO private_prepared_screenplays (cache_key, expires_at, body, checksum)
        VALUES ($1, $2, $3, $4) ON CONFLICT (cache_key) DO NOTHING`, [key, version.snapshotExpires, body, checksum]);
      await db.query('COMMIT');
      return result.rowCount === 1;
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    finally { db.release(); }
  }
  async readAuthorized(version: PreparedVersion): Promise<unknown | null> {
    const key = preparedVersionKey(version);
    if (Date.parse(version.snapshotExpires) <= Date.now()) return null;
    const result = await this.pool.query<{body: Buffer; checksum: string}>('SELECT body, checksum FROM private_prepared_screenplays WHERE cache_key=$1 AND expires_at > clock_timestamp()', [key]);
    const row = result.rows[0];
    if (!row || row.body.length > this.limits.artifactBytes || createHash('sha256').update(row.body).digest('hex') !== row.checksum) return null;
    try { const document: unknown = JSON.parse(row.body.toString('utf8')); checkCanonical(document); return document; }
    catch { return null; }
  }
}
