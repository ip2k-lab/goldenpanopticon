import type { Pool } from 'pg';
import { ServingAuthority } from './serving-authority.js';

/** Observe one committed, receiver-sealed projection with the reader's grants. */
export function servingAuthorityFromDatabase(pool: Pool): ServingAuthority {
  return new ServingAuthority(async () => {
    const result = await pool.query(`SELECT dump_sha256, authority_sha256,
      content_authority_sha256, observed_at, fresh_until, revision::text AS clip_content_revision
      FROM serve.screenplay_current_authority CROSS JOIN serve.clip_content_revision
      WHERE current_user = 'tf2_api' AND session_user = 'tf2_api'
        AND current_setting('transaction_read_only') = 'on'`);
    if (result.rows.length !== 1) throw new Error('Serving authority unavailable');
    const row = result.rows[0];
    const hashes = [row.dump_sha256, row.authority_sha256, row.content_authority_sha256];
    if (!hashes.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
        typeof row.clip_content_revision !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(row.clip_content_revision) ||
        BigInt(row.clip_content_revision) > 9223372036854775807n ||
        !(row.observed_at instanceof Date) || !(row.fresh_until instanceof Date)) {
      throw new Error('Invalid serving authority');
    }
    return {
      visibility: [...hashes, row.clip_content_revision].join(':'),
      databaseNow: row.observed_at.getTime(),
      freshUntil: row.fresh_until.getTime(),
    };
  }, undefined, undefined, undefined, true);
}
