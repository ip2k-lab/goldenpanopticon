-- Optional keyed native participant lookup. Keys never grant permission.
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM catalog.migrations WHERE version=13) THEN
    RAISE EXCEPTION 'Reviewed migration013 required before native participant lookup';
  END IF;
END $$;
SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
-- One permission-filtered witness per revision clock replaces scanning every
-- native event merely to compute a session minimum. NULL clocks stay visible.
CREATE OR REPLACE VIEW serve.player_event_sessions AS
SELECT DISTINCT s.snapshot_id,g.demo_id,g.recorded_at
FROM catalog.snapshots s
JOIN catalog.player_event_revisions g ON g.valid_from<=s.snapshot_id
 AND (g.valid_to IS NULL OR g.valid_to>s.snapshot_id)
WHERE EXISTS (
 SELECT 1 FROM serve.player_events n
 WHERE n.snapshot_id=s.snapshot_id AND n.demo_id=g.demo_id
 AND n.recorded_at IS NOT DISTINCT FROM g.recorded_at
 LIMIT 1 OFFSET 0
);
-- Private lookup keys are never a permission decision. The public membership
-- view repeats every canonical013 gate and rechecks the key against raw JSON.
CREATE TABLE IF NOT EXISTS catalog.player_event_participant_membership (
  steam_id text NOT NULL CHECK(steam_id ~ '^[1-9][0-9]{16}$'),
  player_event_revision_id bigint NOT NULL,
  event_id text NOT NULL,
  PRIMARY KEY(steam_id,player_event_revision_id,event_id),
  FOREIGN KEY(player_event_revision_id,event_id)
    REFERENCES catalog.player_events(player_event_revision_id,event_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);
-- Bound trigger maintenance and parent cascades by the exact event key.
CREATE INDEX IF NOT EXISTS player_event_participant_membership_event
  ON catalog.player_event_participant_membership(player_event_revision_id,event_id);
CREATE OR REPLACE FUNCTION catalog.sync_player_event_participant_membership()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    DELETE FROM catalog.player_event_participant_membership
    WHERE player_event_revision_id=OLD.player_event_revision_id AND event_id=OLD.event_id;
  END IF;
  DELETE FROM catalog.player_event_participant_membership
  WHERE player_event_revision_id=NEW.player_event_revision_id AND event_id=NEW.event_id;
  INSERT INTO catalog.player_event_participant_membership(steam_id,player_event_revision_id,event_id)
  SELECT DISTINCT p->>'steam_id',NEW.player_event_revision_id,NEW.event_id
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.participants)='array' THEN NEW.participants ELSE '[]'::jsonb END) p
  WHERE p->>'steam_id' ~ '^[1-9][0-9]{16}$';
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION catalog.sync_player_event_participant_membership() FROM PUBLIC;
DROP TRIGGER IF EXISTS sync_player_event_participant_membership ON catalog.player_events;
CREATE TRIGGER sync_player_event_participant_membership
AFTER INSERT OR UPDATE OF participants,player_event_revision_id,event_id ON catalog.player_events
FOR EACH ROW EXECUTE FUNCTION catalog.sync_player_event_participant_membership();
INSERT INTO catalog.player_event_participant_membership(steam_id,player_event_revision_id,event_id)
SELECT DISTINCT p->>'steam_id',e.player_event_revision_id,e.event_id
FROM catalog.player_events e
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants)='array' THEN e.participants ELSE '[]'::jsonb END) p
WHERE p->>'steam_id' ~ '^[1-9][0-9]{16}$' ON CONFLICT DO NOTHING;
REVOKE ALL ON catalog.player_event_participant_membership FROM PUBLIC;
CREATE OR REPLACE VIEW serve.player_event_memberships AS
SELECT s.snapshot_id,g.demo_id,e.event_id,e.source_ordinal,d.native_name,e.demo_tick,e.demo_time_ms,e.time_basis,g.recorded_at,g.recorded_at_basis,
  (SELECT jsonb_agg(jsonb_build_object('role',p->>'role','steam_id',p->>'steam_id') ORDER BY ord)
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants)='array' THEN e.participants ELSE '[]'::jsonb END) WITH ORDINALITY AS a(p,ord)) AS participants,
  jsonb_path_query_array(e.participants,'$[*].steam_id') AS participant_steam_ids,
  membership.steam_id AS participant_steam_id
FROM catalog.snapshots s
JOIN catalog.player_event_revisions g ON g.valid_from<=s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id AND r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
JOIN catalog.player_events e ON e.player_event_revision_id=g.player_event_revision_id
JOIN catalog.player_event_participant_membership membership ON membership.player_event_revision_id=e.player_event_revision_id AND membership.event_id=e.event_id
JOIN catalog.player_event_registry d ON d.descriptor_sha256=e.descriptor_sha256
JOIN catalog.player_event_descriptors review ON review.descriptor_sha256=d.descriptor_sha256 AND review.reviewed
  AND review.native_name=d.native_name AND review.roles=d.roles
WHERE EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants)='array' THEN e.participants ELSE '[]'::jsonb END) member WHERE member->>'steam_id'=membership.steam_id)
AND (s.expires_at IS NULL OR s.expires_at>now())
AND EXISTS (SELECT 1 FROM catalog.player_event_registry_provenance provenance
 WHERE provenance.registry_sha256=g.registry_sha256 AND provenance.descriptor_sha256=e.descriptor_sha256)
AND g.demo_id NOT IN (
 SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
 UNION SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id)
AND CASE WHEN jsonb_typeof(e.participants)='array' THEN jsonb_array_length(e.participants)>0 ELSE false END
AND (SELECT array_agg(p->>'role' ORDER BY ord)
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants)='array' THEN e.participants ELSE '[]'::jsonb END) WITH ORDINALITY AS a(p,ord))=d.roles
AND NOT EXISTS (
 SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants)='array' THEN e.participants ELSE '[{}]'::jsonb END) p
 WHERE jsonb_typeof(p) IS DISTINCT FROM 'object'
 OR NOT (p->>'role'=ANY(d.roles)) OR p->>'role' IS NULL OR p->>'role' !~ '^[a-z][a-z0-9_]{0,63}$'
 OR p->>'identity_status' IS DISTINCT FROM 'corroborated'
 OR CASE WHEN p->>'steam_id' ~ '^[1-9][0-9]{16}$' THEN (p->>'steam_id')::numeric NOT BETWEEN 76561197960265729 AND 76561202255233023 ELSE true END
 OR EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=p->>'steam_id')
);
INSERT INTO catalog.migrations(version) VALUES(17) ON CONFLICT DO NOTHING;
COMMIT;
