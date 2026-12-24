BEGIN;
-- Serialize the policy switch with existing packet publication/rebind.
SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
-- Applied012 is immutable. Both registry versions below are source literals.
-- BEGIN SOURCE-CONTROLLED PLAYER EVENT REGISTRY
CREATE OR REPLACE VIEW catalog.player_event_registry AS
SELECT * FROM (VALUES
  ('8a9860824e172a5072113e776d90446713ed8a885b887a797a344e54648511c2','player_healed',ARRAY['patient','healer']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('63e9a7cd4adbbbbaa060a714b747138188c6376fa81bf116e5a3990c10bf6059','player_hurt',ARRAY['attacker','victim']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('df96a52bd74d9c016b626ba917430a4ca0022ad1379b9183a1b442be6501c12e','player_builtobject',ARRAY['subject']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('499fe44be159f82b4fb81d05fe3934ca08453d85262f4a3dd7db0e3db3ad0212','player_carryobject',ARRAY['subject']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('d5434a6931260cd4ac7940ce8585d4af7e68bb8d9c80e17424b0764b497c76ae','player_dropobject',ARRAY['subject']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('c9db4e3fbeab097973649712d163cad83ffdc08dca542017d6dd126e0f377b4d','player_teleported',ARRAY['traveller','builder']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('00679c23a3d9d1f0cf308110e14a1377bc0ee5ad90a31dc8ab5611d0cf192d2e','player_stunned',ARRAY['stunner','victim']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('59586b8c2f1ddd9bce99e253d972cd039615b8987bd7fbc425676b2819269f1e','controlpoint_starttouch',ARRAY['subject']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232'),
  ('511bff916255a44932f658092b485e21537dbd286f08838ab226f80a8dea78f2','controlpoint_endtouch',ARRAY['subject']::text[],'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232')
) AS policy(descriptor_sha256,native_name,roles,registry_sha256);
-- END SOURCE-CONTROLLED PLAYER EVENT REGISTRY
-- BEGIN SOURCE-CONTROLLED REGISTRY PROVENANCE
CREATE OR REPLACE VIEW catalog.player_event_registry_provenance AS
SELECT * FROM (VALUES
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','8a9860824e172a5072113e776d90446713ed8a885b887a797a344e54648511c2'),
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','63e9a7cd4adbbbbaa060a714b747138188c6376fa81bf116e5a3990c10bf6059'),
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','df96a52bd74d9c016b626ba917430a4ca0022ad1379b9183a1b442be6501c12e'),
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','499fe44be159f82b4fb81d05fe3934ca08453d85262f4a3dd7db0e3db3ad0212'),
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','d5434a6931260cd4ac7940ce8585d4af7e68bb8d9c80e17424b0764b497c76ae'),
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','c9db4e3fbeab097973649712d163cad83ffdc08dca542017d6dd126e0f377b4d'),
  ('2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3','00679c23a3d9d1f0cf308110e14a1377bc0ee5ad90a31dc8ab5611d0cf192d2e'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','8a9860824e172a5072113e776d90446713ed8a885b887a797a344e54648511c2'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','63e9a7cd4adbbbbaa060a714b747138188c6376fa81bf116e5a3990c10bf6059'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','df96a52bd74d9c016b626ba917430a4ca0022ad1379b9183a1b442be6501c12e'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','499fe44be159f82b4fb81d05fe3934ca08453d85262f4a3dd7db0e3db3ad0212'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','d5434a6931260cd4ac7940ce8585d4af7e68bb8d9c80e17424b0764b497c76ae'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','c9db4e3fbeab097973649712d163cad83ffdc08dca542017d6dd126e0f377b4d'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','00679c23a3d9d1f0cf308110e14a1377bc0ee5ad90a31dc8ab5611d0cf192d2e'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','59586b8c2f1ddd9bce99e253d972cd039615b8987bd7fbc425676b2819269f1e'),
  ('359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232','511bff916255a44932f658092b485e21537dbd286f08838ab226f80a8dea78f2')
) AS provenance(registry_sha256,descriptor_sha256);
-- END SOURCE-CONTROLLED REGISTRY PROVENANCE
-- Preserve all prior descriptor review/revocation state. Reapplying013 does not
-- fire the statement epoch trigger when no new touch descriptor is missing.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM catalog.player_event_registry p
    WHERE p.descriptor_sha256 IN (
      '59586b8c2f1ddd9bce99e253d972cd039615b8987bd7fbc425676b2819269f1e',
      '511bff916255a44932f658092b485e21537dbd286f08838ab226f80a8dea78f2')
    AND NOT EXISTS (SELECT 1 FROM catalog.player_event_descriptors d WHERE d.descriptor_sha256=p.descriptor_sha256)
  ) THEN
    INSERT INTO catalog.player_event_descriptors(descriptor_sha256,native_name,roles,reviewed)
    SELECT descriptor_sha256,native_name,roles,true FROM catalog.player_event_registry
    WHERE descriptor_sha256 IN (
      '59586b8c2f1ddd9bce99e253d972cd039615b8987bd7fbc425676b2819269f1e',
      '511bff916255a44932f658092b485e21537dbd286f08838ab226f80a8dea78f2')
    ON CONFLICT (descriptor_sha256) DO NOTHING;
  END IF;
END;
$$;
-- Same public columns and012 gates; the sole added gate is exact registry/hash
-- provenance. CREATE OR REPLACE preserves existing view grants and dependencies.
CREATE OR REPLACE VIEW serve.player_events AS
SELECT s.snapshot_id,g.demo_id,e.event_id,e.source_ordinal,d.native_name,e.demo_tick,e.demo_time_ms,e.time_basis,g.recorded_at,g.recorded_at_basis,
  (SELECT jsonb_agg(jsonb_build_object('role',p->>'role','steam_id',p->>'steam_id') ORDER BY ord)
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants)='array' THEN e.participants ELSE '[]'::jsonb END) WITH ORDINALITY AS a(p,ord)) AS participants
FROM catalog.snapshots s
JOIN catalog.player_event_revisions g ON g.valid_from<=s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id AND r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
JOIN catalog.player_events e ON e.player_event_revision_id=g.player_event_revision_id
JOIN catalog.player_event_registry d ON d.descriptor_sha256=e.descriptor_sha256
JOIN catalog.player_event_descriptors review ON review.descriptor_sha256=d.descriptor_sha256 AND review.reviewed
  AND review.native_name=d.native_name AND review.roles=d.roles
WHERE (s.expires_at IS NULL OR s.expires_at>now())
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
REVOKE ALL ON catalog.player_event_registry_provenance FROM PUBLIC;
-- Installing a new source policy also invalidates tokens if descriptor rows
-- preexisted. Reapplying the same migration leaves the epoch unchanged.
UPDATE catalog.privacy_policy SET epoch=epoch+1
WHERE singleton AND NOT EXISTS (SELECT 1 FROM catalog.migrations WHERE version=13);
INSERT INTO catalog.migrations(version) VALUES(13) ON CONFLICT DO NOTHING;
COMMIT;
