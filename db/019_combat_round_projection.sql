-- Typed combat facts and complete, policy-scoped round intervals.
-- Deploy receiver admission before this source migration or any new sidecar.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
ALTER TABLE catalog.gameplay_events ADD COLUMN IF NOT EXISTS kill_detail text;
ALTER TABLE catalog.gameplay_events ADD COLUMN IF NOT EXISTS death_flags_known boolean;
ALTER TABLE catalog.gameplay_events DROP CONSTRAINT IF EXISTS gameplay_kill_detail_check;
ALTER TABLE catalog.gameplay_events ADD CONSTRAINT gameplay_kill_detail_check CHECK (
  (kill_detail IS NULL OR (kind IN ('player_death','player_feign_death') AND kill_detail IN ('headshot','backstab')))
  AND (death_flags_known IS NULL OR kind IN ('player_death','player_feign_death'))
);

-- Existing serving view already applies identity, exclusions, withdrawal and
-- expiry. Rejoin the exact active revision only to project the typed facts.
CREATE OR REPLACE VIEW serve.gameplay_kill_details WITH (security_barrier=true) AS
SELECT v.snapshot_id,v.demo_id,v.event_id,e.kill_detail,e.death_flags_known
FROM serve.gameplay_events v
JOIN catalog.gameplay_revisions g ON g.demo_id=v.demo_id AND g.valid_from<=v.snapshot_id
  AND (g.valid_to IS NULL OR g.valid_to>v.snapshot_id)
JOIN catalog.gameplay_events e ON e.gameplay_revision_id=g.gameplay_revision_id AND e.event_id=v.event_id
WHERE v.kind IN ('player_death','player_feign_death');
REVOKE ALL ON serve.gameplay_kill_details FROM PUBLIC;

-- Project bounded candidate intervals, including incomplete ones so an
-- overlapping incomplete interval cannot be mistaken for an unambiguous round.
-- The API must require exactly one matching interval and is_complete=true.
CREATE OR REPLACE VIEW serve.session_round_intervals WITH (security_barrier=true) AS
SELECT s.snapshot_id,r.demo_id,((p.i->>'ordinal')::numeric)::integer AS round_number,
       (p.i->>'start_ms')::numeric AS start_ms,(p.i->>'end_ms')::numeric AS end_ms,
       (p.i->'complete_boundaries'='true'::jsonb AND p.i->>'end_kind'='round_win') AS is_complete,
       p.i->>'start_kind' AS start_kind
FROM catalog.snapshots s
JOIN catalog.revisions r ON r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.manifest->'round_intervals')='array'
  THEN r.manifest->'round_intervals' ELSE '[]'::jsonb END) AS p(i)
WHERE (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
  AND EXISTS (SELECT FROM serve.clips c WHERE c.snapshot_id=s.snapshot_id AND c.demo_id=r.demo_id)
  AND NOT EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.manifest->'round_intervals')='array' THEN r.manifest->'round_intervals' ELSE '[]'::jsonb END) AS u(i)
    WHERE CASE WHEN u.i->>'start_kind' IN ('round_start','round_active')
      AND jsonb_typeof(u.i->'ordinal')='number' AND jsonb_typeof(u.i->'start_ms')='number'
      AND jsonb_typeof(u.i->'end_ms')='number'
      THEN NOT ((u.i->>'ordinal')::numeric BETWEEN 1 AND 100000
        AND trunc((u.i->>'ordinal')::numeric)=(u.i->>'ordinal')::numeric
        AND (u.i->>'start_ms')::numeric>=0 AND (u.i->>'end_ms')::numeric>(u.i->>'start_ms')::numeric
        AND (u.i->>'end_ms')::numeric<=9007199254740991)
      ELSE true END)
  AND CASE WHEN p.i->>'start_kind' IN ('round_start','round_active')
    AND jsonb_typeof(p.i->'ordinal')='number' AND jsonb_typeof(p.i->'start_ms')='number'
    AND jsonb_typeof(p.i->'end_ms')='number'
    THEN (p.i->>'ordinal')::numeric BETWEEN 1 AND 100000
      AND trunc((p.i->>'ordinal')::numeric)=(p.i->>'ordinal')::numeric
      AND (p.i->>'start_ms')::numeric>=0 AND (p.i->>'end_ms')::numeric>(p.i->>'start_ms')::numeric
      AND (p.i->>'end_ms')::numeric<=9007199254740991
    ELSE false END;
REVOKE ALL ON serve.session_round_intervals FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES (19) ON CONFLICT DO NOTHING;
COMMIT;
