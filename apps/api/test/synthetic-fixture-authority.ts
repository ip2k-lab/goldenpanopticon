import type { Pool } from 'pg';
import type { ServingAuthority } from '../src/serving-authority.js';

/** Test-only authority for narrowly scoped adapter fixtures. These databases do
 * not install receiver-owned projection/grants; they exercise existing policy
 * epoch changes and never claim receiver/production authorization coverage. */
export function syntheticFixtureAuthority(pool: Pool): ServingAuthority {
  return {
    async current() {
      const result = await pool.query('SELECT epoch::text AS epoch FROM serve.policy');
      if (result.rows.length !== 1 || !/^\d+$/.test(result.rows[0].epoch)) {
        throw new Error('Synthetic fixture policy unavailable');
      }
      return result.rows[0].epoch as string;
    },
  } as ServingAuthority;
}
