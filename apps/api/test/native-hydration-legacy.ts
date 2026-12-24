export const LEGACY_NATIVE_HYDRATION_SQL = `SELECT n.event_id,n.demo_id,n.source_ordinal,n.native_name,n.demo_tick,n.demo_time_ms,n.time_basis,n.recorded_at,n.recorded_at_basis,
            (SELECT jsonb_agg(jsonb_build_object('role',p->>'role','steam_id',p->>'steam_id','handle',h.speaker_name) ORDER BY ord)
             FROM jsonb_array_elements(n.participants) WITH ORDINALITY AS person(p,ord)
             LEFT JOIN LATERAL (
               SELECT c.speaker_name FROM serve.clips c WHERE c.snapshot_id=n.snapshot_id AND c.demo_id=n.demo_id
                 AND c.steam_id=p->>'steam_id' AND c.identity_state='corroborated'
                 AND nullif(btrim(c.speaker_name),'') IS NOT NULL AND c.demo_time_ms<=n.demo_time_ms
               ORDER BY c.demo_time_ms DESC,c.source_ordinal DESC NULLS LAST,c.clip_id COLLATE "C" LIMIT 1
             ) h ON true) AS participants
           FROM serve.player_events n WHERE n.snapshot_id=$1 AND n.demo_id=ANY($2::text[])
             AND (n.demo_id,n.event_id) IN (SELECT * FROM unnest($2::text[],$3::text[]))`;
