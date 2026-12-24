BEGIN;
-- Current-format catalogs are rebuilt from verified sidecars. Existing rows
-- have no evidence of packet finality and must not be labeled complete.
ALTER TABLE catalog.player_event_revisions
  ADD COLUMN completeness text NOT NULL,
  ADD COLUMN last_certain_tick bigint,
  ADD CONSTRAINT player_event_finality_check CHECK (
    (completeness = 'complete' AND last_certain_tick IS NULL) OR
    (completeness = 'truncated' AND last_certain_tick IS NOT NULL AND last_certain_tick BETWEEN 0 AND 4294967295)
  );
ALTER TABLE catalog.player_chat_revisions
  ADD COLUMN completeness text NOT NULL,
  ADD COLUMN last_certain_tick bigint,
  ADD CONSTRAINT player_chat_finality_check CHECK (
    (completeness = 'complete' AND last_certain_tick IS NULL) OR
    (completeness = 'truncated' AND last_certain_tick IS NOT NULL AND last_certain_tick BETWEEN 0 AND 4294967295)
  );
-- A witness comes only from an already policy-filtered serving relation. This
-- also permits a verified empty sidecar when another authorized record exposes
-- the same demo. The terminal tick is an observation, never a range bound.
CREATE VIEW serve.player_event_source_finality AS
WITH visible_demos AS (
  SELECT snapshot_id,demo_id FROM serve.clips WHERE has_table_privilege(current_user,'serve.clips','SELECT')
  UNION SELECT snapshot_id,demo_id FROM serve.gameplay_events WHERE has_table_privilege(current_user,'serve.gameplay_events','SELECT')
  UNION SELECT snapshot_id,demo_id FROM serve.player_events WHERE has_table_privilege(current_user,'serve.player_events','SELECT')
  UNION SELECT snapshot_id,demo_id FROM serve.player_chat WHERE has_table_privilege(current_user,'serve.player_chat','SELECT')
), source_revisions AS (
  SELECT demo_id,valid_from,valid_to,speech_revision_id,'native'::text AS source_kind,
         completeness,last_certain_tick,digest AS sidecar_sha256
  FROM catalog.player_event_revisions
  UNION ALL
  SELECT demo_id,valid_from,valid_to,speech_revision_id,'chat'::text,
         completeness,last_certain_tick,digest
  FROM catalog.player_chat_revisions
)
SELECT v.snapshot_id,v.demo_id,p.source_kind,p.completeness,p.last_certain_tick,p.sidecar_sha256
FROM visible_demos v
JOIN catalog.snapshots s ON s.snapshot_id=v.snapshot_id
JOIN source_revisions p ON p.demo_id=v.demo_id AND p.valid_from<=s.snapshot_id
  AND (p.valid_to IS NULL OR p.valid_to>s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=p.speech_revision_id AND r.demo_id=p.demo_id
  AND r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
WHERE (s.expires_at IS NULL OR s.expires_at>now())
  AND CASE p.source_kind
    WHEN 'native' THEN has_table_privilege(current_user,'serve.player_events','SELECT')
    WHEN 'chat' THEN has_table_privilege(current_user,'serve.player_chat','SELECT')
    ELSE false END
  AND NOT EXISTS (
    SELECT 1 FROM catalog.revisions wr JOIN catalog.clips wc ON wc.revision_id=wr.revision_id
    WHERE wr.demo_id=p.demo_id AND (wc.withdrawn OR EXISTS (
      SELECT 1 FROM catalog.withdrawals x WHERE x.clip_id=wc.clip_id
    ))
  );
REVOKE ALL ON serve.player_event_source_finality FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(22) ON CONFLICT DO NOTHING;
COMMIT;
