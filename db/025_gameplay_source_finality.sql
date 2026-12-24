BEGIN;
-- No historical completeness is inferred. Unattested derived revisions remain
-- ineligible for source order until the current normal producer republishes.
ALTER TABLE catalog.gameplay_revisions
  ADD COLUMN completeness text,
  ADD COLUMN last_certain_tick bigint,
  ADD CONSTRAINT gameplay_finality CHECK (
    (completeness IS NULL AND last_certain_tick IS NULL) OR
    (completeness IS NOT NULL AND (
      (completeness = 'complete' AND last_certain_tick IS NULL) OR
      (completeness = 'truncated' AND last_certain_tick IS NOT NULL AND last_certain_tick BETWEEN 0 AND 4294967295)
    ))
  );
-- Existing order seals cannot acquire proof by changing the view definition.
UPDATE catalog.screenplay_order_seals seal SET valid=false
FROM catalog.screenplay_order_revisions o
JOIN catalog.gameplay_revisions g ON g.gameplay_revision_id=o.gameplay_revision_id
WHERE seal.order_revision_id=o.order_revision_id AND seal.valid
  AND (g.completeness IS NULL OR g.completeness<>o.completeness
    OR g.last_certain_tick IS DISTINCT FROM o.last_certain_tick);
CREATE OR REPLACE VIEW catalog.screenplay_source_order_receipts AS
SELECT s.snapshot_id,o.demo_id,o.order_revision_id,o.packet_sha256 AS order_digest,
       o.manifest_sha256,o.completeness,o.last_certain_tick,o.speech_revision_id,
       o.gameplay_revision_id,o.player_event_revision_id,o.chat_revision_id
FROM catalog.snapshots s
JOIN catalog.screenplay_order_revisions o ON true
JOIN catalog.screenplay_order_seals seal ON seal.order_revision_id=o.order_revision_id AND seal.valid
JOIN catalog.screenplay_order_extractors x ON x.extractor_sha256=o.order_extractor_sha256 AND x.enabled
JOIN catalog.revisions r ON r.revision_id=o.speech_revision_id AND r.demo_id=o.demo_id
  AND r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
LEFT JOIN catalog.gameplay_revisions g ON g.demo_id=o.demo_id
  AND g.valid_from<=s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>s.snapshot_id)
LEFT JOIN catalog.player_event_revisions n ON n.demo_id=o.demo_id
  AND n.valid_from<=s.snapshot_id AND (n.valid_to IS NULL OR n.valid_to>s.snapshot_id)
LEFT JOIN catalog.player_chat_revisions c ON c.demo_id=o.demo_id
  AND c.valid_from<=s.snapshot_id AND (c.valid_to IS NULL OR c.valid_to>s.snapshot_id)
WHERE (s.expires_at IS NULL OR s.expires_at>now())
  AND g.gameplay_revision_id IS NOT DISTINCT FROM o.gameplay_revision_id
  AND n.player_event_revision_id IS NOT DISTINCT FROM o.player_event_revision_id
  AND c.chat_revision_id IS NOT DISTINCT FROM o.chat_revision_id
  AND (g.gameplay_revision_id IS NULL OR (g.speech_revision_id=o.speech_revision_id
    AND g.completeness=o.completeness AND g.last_certain_tick IS NOT DISTINCT FROM o.last_certain_tick))
  AND (n.player_event_revision_id IS NULL OR n.speech_revision_id=o.speech_revision_id)
  AND (c.chat_revision_id IS NULL OR c.speech_revision_id=o.speech_revision_id)
  AND NOT EXISTS (
    SELECT FROM catalog.screenplay_order_revisions other
    JOIN catalog.screenplay_order_seals other_seal ON other_seal.order_revision_id=other.order_revision_id AND other_seal.valid
    WHERE other.order_revision_id<>o.order_revision_id AND other.demo_id=o.demo_id
      AND other.speech_revision_id=o.speech_revision_id
      AND other.gameplay_revision_id IS NOT DISTINCT FROM o.gameplay_revision_id
      AND other.player_event_revision_id IS NOT DISTINCT FROM o.player_event_revision_id
      AND other.chat_revision_id IS NOT DISTINCT FROM o.chat_revision_id
  );
INSERT INTO catalog.migrations(version) VALUES(25);
COMMIT;
