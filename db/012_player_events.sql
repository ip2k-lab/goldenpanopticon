BEGIN;
-- Private review registry: a descriptor is publishable only after its complete
-- human-role semantics and its native name have been explicitly reviewed.
CREATE TABLE catalog.player_event_descriptors (
  descriptor_sha256 text PRIMARY KEY CHECK (descriptor_sha256 ~ '^[a-f0-9]{64}$'),
  native_name text NOT NULL CHECK (native_name ~ '^[a-z][a-z0-9_]{0,63}$'),
  roles text[] NOT NULL CHECK (cardinality(roles) > 0 AND array_position(roles,NULL) IS NULL),
  reviewed boolean NOT NULL DEFAULT false
);
-- BEGIN SOURCE-CONTROLLED PLAYER EVENT REGISTRY
CREATE VIEW catalog.player_event_registry AS
SELECT * FROM (VALUES
  ('8a9860824e172a5072113e776d90446713ed8a885b887a797a344e54648511c2','player_healed',ARRAY['patient','healer']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3'),
  ('63e9a7cd4adbbbbaa060a714b747138188c6376fa81bf116e5a3990c10bf6059','player_hurt',ARRAY['attacker','victim']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3'),
  ('df96a52bd74d9c016b626ba917430a4ca0022ad1379b9183a1b442be6501c12e','player_builtobject',ARRAY['subject']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3'),
  ('499fe44be159f82b4fb81d05fe3934ca08453d85262f4a3dd7db0e3db3ad0212','player_carryobject',ARRAY['subject']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3'),
  ('d5434a6931260cd4ac7940ce8585d4af7e68bb8d9c80e17424b0764b497c76ae','player_dropobject',ARRAY['subject']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3'),
  ('c9db4e3fbeab097973649712d163cad83ffdc08dca542017d6dd126e0f377b4d','player_teleported',ARRAY['traveller','builder']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3'),
  ('00679c23a3d9d1f0cf308110e14a1377bc0ee5ad90a31dc8ab5611d0cf192d2e','player_stunned',ARRAY['stunner','victim']::text[],'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3')
) AS policy(descriptor_sha256,native_name,roles,registry_sha256);
INSERT INTO catalog.player_event_descriptors(descriptor_sha256,native_name,roles,reviewed)
SELECT descriptor_sha256,native_name,roles,true FROM catalog.player_event_registry;
-- END SOURCE-CONTROLLED PLAYER EVENT REGISTRY
-- Registry revocation affects retained snapshots and invalidates cached policy state.
CREATE TRIGGER player_event_descriptors_policy_epoch AFTER INSERT OR UPDATE OR DELETE
ON catalog.player_event_descriptors FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
CREATE TABLE catalog.player_event_revisions (
  player_event_revision_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  demo_id text NOT NULL, digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991), extractor_revision text NOT NULL,
  extractor_sha256 text NOT NULL CHECK (extractor_sha256 ~ '^[a-f0-9]{64}$'),
  registry_sha256 text NOT NULL CHECK (registry_sha256 ~ '^[a-f0-9]{64}$'),
  CHECK (extractor_revision='sha256:'||extractor_sha256),
  speech_revision_id bigint NOT NULL REFERENCES catalog.revisions,
  recorded_at timestamptz, recorded_at_basis text CHECK (recorded_at_basis='source.session_at_listing'),
  CHECK ((recorded_at IS NULL)=(recorded_at_basis IS NULL)),
  valid_from bigint NOT NULL REFERENCES catalog.snapshots, valid_to bigint REFERENCES catalog.snapshots,
  UNIQUE(demo_id,digest,speech_revision_id)
);
CREATE UNIQUE INDEX one_current_player_event_revision ON catalog.player_event_revisions(demo_id) WHERE valid_to IS NULL;
CREATE TABLE catalog.player_event_census (
  player_event_revision_id bigint NOT NULL REFERENCES catalog.player_event_revisions,
  descriptor_sha256 text NOT NULL CHECK (descriptor_sha256 ~ '^[a-f0-9]{64}$'),
  native_name text NOT NULL CHECK (length(native_name) BETWEEN 1 AND 256),
  observed_count bigint NOT NULL CHECK (observed_count >= 0),
  unresolved_count bigint NOT NULL CHECK (unresolved_count BETWEEN 0 AND observed_count),
  PRIMARY KEY(player_event_revision_id,descriptor_sha256)
);
CREATE TABLE catalog.player_events (
  player_event_revision_id bigint NOT NULL REFERENCES catalog.player_event_revisions,
  event_id text NOT NULL CHECK (event_id ~ '^[a-f0-9]{64}$'), source_ordinal integer NOT NULL CHECK (source_ordinal BETWEEN 1 AND 5000000),
  descriptor_sha256 text NOT NULL REFERENCES catalog.player_event_descriptors,
  demo_tick bigint NOT NULL CHECK (demo_tick BETWEEN 0 AND 4294967295), demo_time_ms bigint NOT NULL CHECK (demo_time_ms BETWEEN 0 AND 9007199254740991),
  time_basis text NOT NULL CHECK (time_basis IN ('server_info_interval_per_tick','header_duration_over_ticks_estimate')),
  participants jsonb NOT NULL,
  CHECK ((demo_time_ms IS NULL) = (time_basis IS NULL)),
  PRIMARY KEY(player_event_revision_id,event_id), UNIQUE(player_event_revision_id,source_ordinal)
);
CREATE INDEX player_events_time ON catalog.player_events(player_event_revision_id,demo_time_ms,source_ordinal,event_id);
-- The catalog writer is trusted to establish completeness from reviewed wire
-- semantics. The view independently validates every identity and role, and
-- constructs the output rather than forwarding the stored JSON.
CREATE VIEW serve.player_events AS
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
REVOKE ALL ON catalog.player_event_registry,catalog.player_event_descriptors,catalog.player_event_revisions,catalog.player_event_census,catalog.player_events,serve.player_events FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(12) ON CONFLICT DO NOTHING;
COMMIT;
