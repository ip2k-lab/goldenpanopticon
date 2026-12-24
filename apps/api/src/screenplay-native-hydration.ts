/** Fence the permitted native rows to the requested demo/event keys.
 * Prefilter bounded demo/event arrays before materialization; apply their exact
 * zipped pairs in selected_native before resolving participants or handles.
 * Independent index predicates avoid multiplying requested keys through the
 * protected view's registry joins. Cross-pair candidates never reach output.
 * Resolve public handles once per bounded page, never once per participant.
 * Both inputs remain current-policy serving views. The final lateral lookup
 * preserves the exact latest corroborated nonblank handle at each event time.
 * No cross-request cache, raw table, new privilege or stored private handle.
 */
export const NATIVE_HYDRATION_SQL = `WITH public_native AS MATERIALIZED (
  SELECT n.* FROM serve.player_events n
  WHERE n.snapshot_id=$1 AND n.demo_id=ANY($2::text[])
    AND n.event_id=ANY($3::text[])
), selected_native AS MATERIALIZED (
  SELECT n.* FROM public_native n
  WHERE (n.demo_id,n.event_id) IN (SELECT * FROM unnest($2::text[],$3::text[]))
), participant_keys AS MATERIALIZED (
  SELECT n.demo_id,p->>'steam_id' AS steam_id,max(n.demo_time_ms) AS latest_time
  FROM selected_native n CROSS JOIN LATERAL jsonb_array_elements(n.participants) p
  GROUP BY n.demo_id,p->>'steam_id'
), public_handles AS MATERIALIZED (
  SELECT c.demo_id,c.steam_id,c.speaker_name,c.demo_time_ms,c.source_ordinal,c.clip_id
  FROM serve.clips c JOIN participant_keys k ON k.demo_id=c.demo_id AND k.steam_id=c.steam_id
  WHERE c.snapshot_id=$1 AND c.demo_id=ANY($2::text[])
    AND c.identity_state='corroborated' AND nullif(btrim(c.speaker_name),'') IS NOT NULL
    AND c.demo_time_ms<=k.latest_time
)
SELECT n.event_id,n.demo_id,n.source_ordinal,n.native_name,n.demo_tick,n.demo_time_ms,n.time_basis,n.recorded_at,n.recorded_at_basis,
  (SELECT jsonb_agg(jsonb_build_object('role',p->>'role','steam_id',p->>'steam_id','handle',h.speaker_name) ORDER BY ord)
   FROM jsonb_array_elements(n.participants) WITH ORDINALITY AS person(p,ord)
   LEFT JOIN LATERAL (
     SELECT c.speaker_name FROM public_handles c
     WHERE c.demo_id=n.demo_id AND c.steam_id=p->>'steam_id' AND c.demo_time_ms<=n.demo_time_ms
     ORDER BY c.demo_time_ms DESC,c.source_ordinal DESC NULLS LAST,c.clip_id COLLATE "C" LIMIT 1
   ) h ON true) AS participants
FROM selected_native n`;
