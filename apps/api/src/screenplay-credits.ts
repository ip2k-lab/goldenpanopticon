import type { Pool } from 'pg';
import { HttpError } from './catalog.js';

export type Credits = { map: string | null; recorded_at: string | null; cast: { steam_id: string; name: string; classes: string[]; has_voice: boolean }[]; order_by: string };

/** Only policy-filtered serving views are read. The roster, never events, determines membership. */
export async function credits(pool: Pool, snapshot: string, demo: string): Promise<Credits | undefined> {
  try {
    const { rows } = await pool.query(`
      WITH roster AS MATERIALIZED (
        SELECT steam_id, min(first_seen_handle) AS name FROM serve.session_roster
        WHERE snapshot_id=$1::bigint AND demo_id=$2 GROUP BY steam_id
      ), demo_clips AS MATERIALIZED (
        SELECT steam_id, map, recorded_at FROM serve.clips WHERE snapshot_id=$1::bigint AND demo_id=$2
      ), speakers AS (
        SELECT DISTINCT steam_id FROM demo_clips WHERE steam_id IS NOT NULL
      ), metadata AS (
        SELECT min(map) AS map, min(recorded_at) AS recorded_at
        FROM demo_clips
      ), demo_events AS MATERIALIZED (
        -- Evaluate the protected event view once, then reuse only roster observations.
        SELECT demo_tick, actor_steam_id, actor_identity_status,
          target_steam_id, target_identity_status, player_class, participants
        FROM serve.gameplay_events WHERE snapshot_id=$1::bigint AND demo_id=$2
      ), observations AS (
        SELECT e.demo_tick, e.actor_steam_id AS steam_id, e.player_class
        FROM demo_events e WHERE e.actor_identity_status='corroborated'
        UNION ALL
        SELECT e.demo_tick, e.target_steam_id, NULL FROM demo_events e
        WHERE e.target_identity_status='corroborated'
        UNION ALL
        SELECT e.demo_tick, p->>'steam_id', NULL FROM demo_events e
        CROSS JOIN LATERAL jsonb_array_elements(e.participants) p
        WHERE p->>'identity_status'='corroborated'
      )
      SELECT r.steam_id,r.name,m.map,m.recorded_at,(s.steam_id IS NOT NULL) AS has_voice,
        min(o.demo_tick) FILTER (WHERE o.demo_tick>=0) AS first_tick,
        array_agg(DISTINCT o.player_class ORDER BY o.player_class) FILTER
          (WHERE o.player_class IN ('scout','soldier','pyro','demoman','heavy','engineer','medic','sniper','spy')) AS classes
      FROM roster r CROSS JOIN metadata m LEFT JOIN speakers s ON s.steam_id=r.steam_id LEFT JOIN observations o ON o.steam_id=r.steam_id
      GROUP BY r.steam_id,r.name,m.map,m.recorded_at,s.steam_id
      ORDER BY first_tick ASC NULLS LAST,r.steam_id COLLATE "C" ASC`, [snapshot, demo]);
    if (!rows.length) return undefined;
    return { map: rows[0].map ?? null, recorded_at: rows[0].recorded_at == null ? null : new Date(rows[0].recorded_at).toISOString(),
      cast: rows.map(r => ({ steam_id: r.steam_id, name: r.name ?? r.steam_id, classes: r.classes ?? [], has_voice: r.has_voice })),
      order_by: 'first_gameplay_tick_then_steam_id' };
  } catch (error) {
    if (['42P01', '42501'].includes(String((error as {code?: string}).code)))
      throw new HttpError(503, 'Credits unavailable for this catalog');
    throw error;
  }
}
