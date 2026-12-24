import type { Pool } from 'pg';

// Optional protected view: older receivers retain speech-only profiles/directory.
// Probe every operation so revoking the grant takes effect without a restart.
export async function hasPlayerRoster(pool: Pool): Promise<boolean> {
  return (await pool.query("SELECT coalesce(has_table_privilege(to_regclass('serve.session_roster'),'SELECT'),false) AS player_roster")).rows[0]?.player_roster === true;
}

// Roster membership from the current whole-snapshot screenplay publication. Its
// builder copies each demo's cast from serve.session_roster with grants the
// receiver checks against this role, and the publication view drops it as soon
// as the authority changes. A demo-scoped publication would truncate the roster,
// so only kind 'snapshot' counts. Planning this is about 2 MB; planning
// serve.session_roster on the cloud overlay is about 120 MB.
// Undefined when no current snapshot publication is readable.
export async function publishedRosterMember(pool: Pool, snapshot: string, id: string): Promise<boolean | undefined> {
  const ready = (await pool.query(`SELECT
    coalesce(has_table_privilege(to_regclass('serve.screenplay_publications'),'SELECT'),false)
    AND coalesce(has_table_privilege(to_regclass('serve.screenplay_demos'),'SELECT'),false) AS ready`)).rows[0]?.ready;
  if (ready !== true) return undefined;
  const row = (await queryPlayerDirectory(pool, `WITH published AS MATERIALIZED (
    SELECT publication_id FROM serve.screenplay_publications
    WHERE snapshot_id=$1::bigint AND build_scope->>'kind'='snapshot'
  ) SELECT EXISTS(SELECT FROM published) AS published,
    EXISTS(SELECT FROM serve.screenplay_demos d JOIN published p USING(publication_id)
      WHERE d.variant=0 AND d.credits->'cast' @> jsonb_build_array(jsonb_build_object('steam_id',$2::text))) AS member`,
  [snapshot, id])).rows[0];
  if (row?.published !== true) return undefined;
  return row.member === true;
}

// $1 is one retained snapshot. A profile additionally binds $2 to its identity.
// Roster observations have zero recordings: membership never manufactures speech.
// Session metadata comes from the same visible speech scope as the protected roster.
// A keyed session map avoids a badly underestimated roster × session nested loop
// behind security-barrier views; its size is one metadata item per visible session.
export function playerObservations(onePlayer: boolean, publishedRoster = false): string {
  const roster = publishedRoster ? `published AS MATERIALIZED (
    SELECT publication_id FROM serve.screenplay_publications
    WHERE snapshot_id=$1 AND build_scope->>'kind'='snapshot'
  ), demos AS MATERIALIZED (
    SELECT d.demo_id,d.credits FROM serve.screenplay_demos d
    JOIN published p USING(publication_id) WHERE d.variant=0
  ), roster AS MATERIALIZED (
    SELECT d.demo_id,p->>'steam_id' AS steam_id,p->>'name' AS first_seen_handle
    FROM demos d CROSS JOIN LATERAL jsonb_array_elements(d.credits->'cast') p
    ${onePlayer ? "WHERE p->>'steam_id'=$2" : ''}
  ), dates AS MATERIALIZED (
    -- Preserve PostgreSQL timestamp precision and the profile's speech-only
    -- metadata semantics. Credits' JSON timestamps pass through JavaScript.
    -- Group once rather than executing the protected view per roster session.
    SELECT demo_id,min(map) AS map,min(recorded_at) AS recorded_at
    FROM serve.clips WHERE snapshot_id=$1 GROUP BY demo_id
  ), roster_dates AS MATERIALIZED (
    SELECT coalesce(jsonb_object_agg(demo_id,to_jsonb(d)),'{}'::jsonb) AS dates FROM dates d
  )` : `roster AS MATERIALIZED (
    SELECT * FROM serve.session_roster WHERE snapshot_id=$1 ${onePlayer ? 'AND steam_id=$2' : ''}
  ), roster_dates AS MATERIALIZED (
    SELECT coalesce(jsonb_object_agg(r.demo_id,to_jsonb(m)),'{}'::jsonb) AS dates
    FROM (SELECT DISTINCT demo_id FROM roster) r
    CROSS JOIN LATERAL (SELECT min(map) AS map,min(recorded_at) AS recorded_at
      FROM serve.clips c WHERE c.snapshot_id=$1 AND c.demo_id=r.demo_id) m
  )`;
  return `WITH ${roster}, observations AS MATERIALIZED (
    SELECT steam_id,demo_id,map,recorded_at,
      coalesce(nullif(speaker_name,''),'Unknown speaker') AS name,
      coalesce(nullif(speaker_first_seen_handle,''),nullif(speaker_name,''),'Unknown speaker') AS first_name,
      nullif(speaker_first_seen_steam_id,'') AS first_steam_id,
      count(*)::int AS clip_count,min(source_ordinal)::bigint AS ordinal,(array_agg(clip_id ORDER BY source_ordinal,clip_id))[1] AS tie,
      max(source_ordinal)::bigint AS last_ordinal,(array_agg(clip_id ORDER BY source_ordinal DESC,clip_id DESC))[1] AS last_tie
    FROM serve.clips WHERE snapshot_id=$1 ${onePlayer ? 'AND steam_id=$2' : ''}
    ${publishedRoster ? 'AND EXISTS(SELECT FROM published)' : ''}
    GROUP BY steam_id,demo_id,map,recorded_at,5,6,7
    UNION ALL
    SELECT r.steam_id,r.demo_id,d.dates->r.demo_id->>'map',
      (d.dates->r.demo_id->>'recorded_at')::timestamptz,
      coalesce(nullif(r.first_seen_handle,''),'Unknown speaker'),
      coalesce(nullif(r.first_seen_handle,''),'Unknown speaker'),r.steam_id,
      0::int,-1::bigint,''::text,-1::bigint,''::text
    FROM roster r CROSS JOIN roster_dates d
  )`;
}

// Keep planner settings local to this read. On the protected multi-view roster
// scan, JIT compilation costs more than executing the directory query itself.
export async function queryPlayerDirectory(pool: Pool, sql: string, values: unknown[]) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL jit=off');
    await client.query("SET LOCAL statement_timeout='5s'");
    const result = await client.query(sql,values);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}
