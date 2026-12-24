/** Private experiment only. The transaction's first authority read is the
 * authorization point for this response, including any cache hit. */
import type {Pool} from 'pg';
import {PgScreenplayCatalog} from './screenplay-catalog.js';
import {PgTranscriptCatalog} from './transcript-catalog.js';
import type {PreparedVersion} from './prepared-screenplay-store.js';

export async function withPreparedAuthority<T>(pool: Pool, demoId: string,
  use: (version: PreparedVersion) => Promise<T>): Promise<T> {
  if (!demoId || demoId.length > 200) throw new Error('Invalid demo');
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Both catalogs use only query() during this operation. One client pins all
    // authority reads to the same PostgreSQL transaction snapshot.
    const transaction = client as unknown as Pool;
    const transcript = new PgTranscriptCatalog(transaction);
    const catalog = new PgScreenplayCatalog(transaction);
    const epoch = await transcript.policy();
    const snapshot = await transcript.snapshot();
    if (!snapshot?.snapshot_id || !snapshot.expires_at) throw new Error('No current bounded snapshot');
    const expiry = new Date(snapshot.expires_at).getTime();
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error('Snapshot expired');
    const contentAuthority = await catalog.contentAuthority();
    const result = await use({demoId, snapshot:snapshot.snapshot_id,
      snapshotExpires:new Date(expiry).toISOString(), epoch, contentAuthority});
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
