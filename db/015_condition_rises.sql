BEGIN;
-- No producers are enabled by migration. Coordinator pins an accepted immutable binary separately.
CREATE TABLE catalog.condition_extractors (
  parser_revision text PRIMARY KEY CHECK (parser_revision ~ '^[a-f0-9]{64}$'),
  policy_sha256 text NOT NULL CHECK (policy_sha256='8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6'),
  enabled boolean NOT NULL DEFAULT false
);
CREATE TABLE catalog.gameplay_condition_revisions (
  gameplay_revision_id bigint PRIMARY KEY REFERENCES catalog.gameplay_revisions ON DELETE CASCADE,
  policy_sha256 text NOT NULL CHECK(policy_sha256='8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6')
);
CREATE TABLE catalog.gameplay_event_order (
  gameplay_revision_id bigint NOT NULL REFERENCES catalog.gameplay_condition_revisions ON DELETE CASCADE,
  event_id text NOT NULL,
  order_numerator bigint NOT NULL CHECK(order_numerator BETWEEN 1 AND 5242880100000),
  PRIMARY KEY(gameplay_revision_id,event_id),UNIQUE(gameplay_revision_id,order_numerator),
  FOREIGN KEY(gameplay_revision_id,event_id) REFERENCES catalog.gameplay_events(gameplay_revision_id,event_id) ON DELETE CASCADE
);
CREATE TABLE catalog.gameplay_condition_sources (
  gameplay_revision_id bigint NOT NULL,
  event_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost')),
  policy_sha256 text NOT NULL CHECK (policy_sha256='8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6'),
  native_message_ordinal integer NOT NULL CHECK(native_message_ordinal BETWEEN 1 AND 5000000),
  entity_index integer NOT NULL CHECK(entity_index BETWEEN 1 AND 256),
  serial_number integer NOT NULL CHECK(serial_number BETWEEN 0 AND 1023),
  identity_epoch bigint NOT NULL CHECK(identity_epoch BETWEEN 1 AND 9007199254740991),
  previous_tick bigint NOT NULL CHECK(previous_tick BETWEEN 0 AND 4294967294),
  current_tick bigint NOT NULL CHECK(current_tick BETWEEN 1 AND 4294967295 AND previous_tick<current_tick),
  subject_steam_id text NOT NULL CHECK(CASE WHEN subject_steam_id ~ '^[1-9][0-9]{16}$' THEN subject_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END),
  interval_per_tick double precision NOT NULL CHECK(interval_per_tick BETWEEN 0.001 AND 0.1),
  PRIMARY KEY(gameplay_revision_id,event_id),
  UNIQUE(gameplay_revision_id,native_message_ordinal,entity_index,kind),
  FOREIGN KEY(gameplay_revision_id,event_id) REFERENCES catalog.gameplay_events(gameplay_revision_id,event_id) ON DELETE CASCADE
);
CREATE INDEX gameplay_native_jump_family ON catalog.gameplay_events(gameplay_revision_id) WHERE kind IN ('rocket_jump','sticky_jump');
REVOKE ALL ON catalog.condition_extractors,catalog.gameplay_condition_sources,catalog.gameplay_condition_revisions,catalog.gameplay_event_order FROM PUBLIC;
CREATE TRIGGER condition_extractors_policy_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog.condition_extractors
FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
CREATE TRIGGER condition_source_revocation_epoch AFTER UPDATE OR DELETE ON catalog.gameplay_condition_sources
FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
CREATE TRIGGER condition_order_revocation_epoch AFTER UPDATE OR DELETE ON catalog.gameplay_event_order
FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
CREATE TRIGGER condition_revision_revocation_epoch AFTER UPDATE OR DELETE ON catalog.gameplay_condition_revisions
FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
CREATE OR REPLACE VIEW serve.gameplay_events AS
SELECT s.snapshot_id,g.demo_id,e.event_id,e.source_ordinal,e.kind,e.demo_time_ms,e.demo_tick,e.time_basis,e.round_number,e.round_time_ms,e.round_time_basis,e.recorded_at,e.recorded_at_basis,e.map,e.actor_steam_id,
  CASE WHEN e.kind IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') THEN (
    -- The source revision, actor and whole-demo withdrawal predicates below also gate this label.
    SELECT c.speaker_name FROM catalog.clips c
    WHERE c.revision_id=g.speech_revision_id AND c.steam_id=e.actor_steam_id
      AND c.identity_state='corroborated' AND NOT c.withdrawn
      AND c.demo_time_ms<=e.demo_time_ms AND nullif(btrim(c.speaker_name),'') IS NOT NULL
    ORDER BY c.demo_time_ms DESC,c.source_ordinal DESC NULLS LAST,c.clip_id COLLATE "C"
    LIMIT 1
  ) ELSE e.actor_handle END AS actor_handle,e.actor_identity_status,e.target_steam_id,e.target_handle,e.target_identity_status,e.team,e.player_class,e.actor_context_basis,e.x,e.y,e.z,e.callout,e.callout_basis,e.location_basis,e.location_xy_tick,e.location_z_tick,e.actor_is_world,e.participants,e.environment_value,e.environment_basis,e.environment_confidence,e.headshot,e.assist_status,e.target_status,e.object_type
FROM catalog.snapshots s
JOIN catalog.gameplay_revisions g ON g.valid_from <= s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to > s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id AND r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id)
JOIN catalog.gameplay_events e ON e.gameplay_revision_id=g.gameplay_revision_id
LEFT JOIN catalog.gameplay_condition_revisions cr ON cr.gameplay_revision_id=e.gameplay_revision_id
LEFT JOIN catalog.gameplay_event_order eo ON eo.gameplay_revision_id=e.gameplay_revision_id AND eo.event_id=e.event_id
LEFT JOIN catalog.gameplay_condition_sources cs ON cs.gameplay_revision_id=e.gameplay_revision_id AND cs.event_id=e.event_id
LEFT JOIN catalog.condition_extractors ce ON ce.parser_revision=g.parser_revision AND ce.policy_sha256=cs.policy_sha256 AND ce.enabled
WHERE (s.expires_at IS NULL OR s.expires_at > now())
AND (cr.gameplay_revision_id IS NULL OR eo.event_id IS NOT NULL)
AND (e.kind NOT IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') OR (
  (e.kind<>'condition_blast_jump' OR NOT EXISTS (SELECT 1 FROM catalog.gameplay_events nj WHERE nj.gameplay_revision_id=e.gameplay_revision_id AND nj.kind IN ('rocket_jump','sticky_jump')))
  AND cr.policy_sha256=cs.policy_sha256 AND cs.kind=e.kind AND cs.policy_sha256='8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6' AND ce.parser_revision IS NOT NULL
  AND cs.current_tick=e.demo_tick AND cs.subject_steam_id=e.actor_steam_id
  AND e.demo_tick BETWEEN 1 AND 4294967295 AND cs.previous_tick>=0 AND cs.previous_tick<e.demo_tick
  AND (e.demo_tick-cs.previous_tick)*cs.interval_per_tick<=1
  AND e.demo_time_ms=floor(e.demo_tick*cs.interval_per_tick*1000+0.5)::bigint
  AND e.time_basis='server_info_interval_per_tick' AND e.actor_identity_status='corroborated'
  AND CASE WHEN e.actor_steam_id ~ '^[1-9][0-9]{16}$' THEN e.actor_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END
  AND e.actor_handle IS NULL AND NOT e.actor_is_world
  AND e.target_identity_status IS NULL AND e.target_steam_id IS NULL AND e.target_handle IS NULL
  AND e.participants='[]'::jsonb AND e.assist_status IS NULL AND e.target_status IS NULL AND e.object_type IS NULL
  AND e.team IS NULL AND e.player_class IS NULL AND e.actor_context_basis IS NULL
  AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.location_basis IS NULL AND e.location_xy_tick IS NULL AND e.location_z_tick IS NULL
  AND e.callout IS NULL AND e.callout_basis IS NULL AND e.environment_value IS NULL AND e.environment_basis IS NULL AND e.environment_confidence IS NULL AND e.headshot IS NULL
))
AND g.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
)
AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (
  (CASE WHEN e.kind IN ('object_destroyed','teamplay_capture_blocked') THEN e.actor_identity_status IS NOT NULL AND NOT e.actor_is_world AND ((e.target_status='present' AND e.target_identity_status IS NOT NULL) OR (e.target_status='none' AND e.target_identity_status IS NULL)) WHEN e.kind IN ('player_death','player_feign_death') THEN e.target_identity_status IS NOT NULL AND (e.actor_identity_status IS NOT NULL OR e.actor_is_world) WHEN e.kind IN ('player_team','player_spawn','player_changeclass','player_chargedeployed','rocket_jump','rocket_jump_landed','sticky_jump','sticky_jump_landed','condition_blast_jump','condition_invulnerable','condition_critical_boost') THEN e.actor_identity_status IS NOT NULL AND e.target_identity_status IS NULL AND NOT e.actor_is_world WHEN e.kind IN ('teamplay_round_start','teamplay_round_win') THEN e.actor_identity_status IS NULL AND e.target_identity_status IS NULL AND NOT e.actor_is_world AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.player_class IS NULL AND (e.actor_context_basis IS NULL OR e.actor_context_basis='game_event') AND e.environment_value IS NULL ELSE false END) AND
  (CASE WHEN jsonb_typeof(e.participants) <> 'array' THEN false WHEN e.kind IN ('player_death','player_feign_death','object_destroyed') THEN (e.assist_status = 'none' AND jsonb_array_length(e.participants) = 0) OR (e.assist_status = 'present' AND jsonb_array_length(e.participants) = 1) ELSE jsonb_array_length(e.participants) = 0 END) AND
  (NOT e.actor_is_world OR (e.actor_identity_status IS NULL AND e.actor_steam_id IS NULL AND e.actor_handle IS NULL AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.environment_value IS NULL)) AND
  NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants) = 'array' THEN e.participants ELSE '[{}]'::jsonb END) p WHERE p->>'role' IS DISTINCT FROM 'assist' OR p->>'identity_status' IS DISTINCT FROM 'corroborated' OR CASE WHEN p->>'steam_id' ~ '^[1-9][0-9]{16}$' THEN (p->>'steam_id')::numeric NOT BETWEEN 76561197960265729 AND 76561202255233023 ELSE true END OR EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=p->>'steam_id')) AND
  ((e.actor_identity_status IS NULL AND e.actor_steam_id IS NULL AND e.actor_handle IS NULL) OR (e.actor_identity_status='corroborated' AND CASE WHEN e.actor_steam_id ~ '^[1-9][0-9]{16}$' THEN e.actor_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.actor_steam_id)))
  AND ((e.target_identity_status IS NULL AND e.target_steam_id IS NULL AND e.target_handle IS NULL) OR (e.target_identity_status='corroborated' AND CASE WHEN e.target_steam_id ~ '^[1-9][0-9]{16}$' THEN e.target_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.target_steam_id)))
));
-- Only positions of already eligible serving rows are exposed; no private census or subject proof.
CREATE VIEW serve.gameplay_event_order AS
SELECT e.snapshot_id,e.demo_id,e.event_id,o.order_numerator
FROM catalog.gameplay_event_order o
JOIN catalog.gameplay_revisions g ON g.gameplay_revision_id=o.gameplay_revision_id
JOIN serve.gameplay_events e ON e.demo_id=g.demo_id AND e.event_id=o.event_id
  AND g.valid_from<=e.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>e.snapshot_id);
REVOKE ALL ON serve.gameplay_event_order FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(15) ON CONFLICT DO NOTHING;
COMMIT;
