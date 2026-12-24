import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import pg from 'pg';

// Public-universe individual SteamID64, with a nonzero 32-bit account number.
const minimum = 76561197960265729n;
const maximum = 76561202255233023n;
export function parseExclusions(raw) {
  const config = JSON.parse(raw);
  if (
    !config ||
    Array.isArray(config) ||
    typeof config !== 'object' ||
    Object.keys(config).sort().join(',') !== 'schema_version,steam_ids' ||
    config.schema_version !== 1 ||
    !Array.isArray(config.steam_ids)
  )
    throw Error('invalid exclusions configuration');
  const ids = new Set();
  for (const id of config.steam_ids) {
    if (
      typeof id !== 'string' ||
      !/^[1-9][0-9]{16}$/.test(id) ||
      BigInt(id) < minimum ||
      BigInt(id) > maximum ||
      ids.has(id)
    )
      throw Error('invalid or duplicate SteamID64');
    ids.add(id);
  }
  return [...ids].sort();
}

export async function syncExclusions({ configPath, databaseUrl }) {
  if (!configPath || !databaseUrl) throw Error('configuration path and database URL required');
  // Validation happens before opening a transaction, so failures preserve last good state.
  const ids = parseExclusions(await readFile(configPath, 'utf8'));
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    const old = (
      await db.query('SELECT steam_id FROM catalog.excluded_speakers ORDER BY steam_id')
    ).rows.map((row) => row.steam_id);
    const changed = old.length !== ids.length || old.some((id, i) => id !== ids[i]);
    if (changed) {
      await db.query(
        'DELETE FROM catalog.excluded_speakers WHERE NOT (steam_id = ANY($1::text[]))',
        [ids],
      );
      await db.query(
        'INSERT INTO catalog.excluded_speakers(steam_id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING',
        [ids],
      );
    }
    await db.query('COMMIT');
    return { changed };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  syncExclusions({ configPath: process.argv[2], databaseUrl: process.env.DATABASE_URL })
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
