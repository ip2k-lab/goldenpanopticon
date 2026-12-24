import type pg from 'pg';

/**
 * Roles the migrations and the API name outright, so several test files need the
 * same one. A role belongs to the whole PostgreSQL cluster and the files run in
 * parallel: a file that drops one breaks every other file whose database still
 * grants to it. Create them here, and never drop them. Roles with a random or
 * file-specific name stay with their own test.
 */
type SharedRole = 'tf2_api' | 'tf2_db_owner';

export async function ensureSharedRoles(db: Pick<pg.Pool, 'query'>, ...roles: SharedRole[]) {
  // Two files can pass a "does it exist" check at once, so create and accept the loser.
  for (const role of roles) await db.query(`DO $$ BEGIN CREATE ROLE ${role};
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
}
