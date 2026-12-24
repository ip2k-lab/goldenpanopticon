BEGIN;
CREATE TABLE IF NOT EXISTS catalog.gameplay_revisions (
  gameplay_revision_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  demo_id text NOT NULL, digest text NOT NULL,
  valid_from bigint NOT NULL REFERENCES catalog.snapshots,
  valid_to bigint REFERENCES catalog.snapshots,
  parser_revision text NOT NULL, generation bigint NOT NULL CHECK (generation > 0),
  speech_revision_id bigint NOT NULL REFERENCES catalog.revisions,
  UNIQUE(demo_id,digest,speech_revision_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_gameplay_revision ON catalog.gameplay_revisions(demo_id) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS gameplay_revision_snapshot ON catalog.gameplay_revisions(demo_id,valid_from,valid_to);
CREATE TABLE IF NOT EXISTS catalog.gameplay_events (
  gameplay_revision_id bigint NOT NULL REFERENCES catalog.gameplay_revisions,
  event_id text NOT NULL, source_ordinal integer NOT NULL, kind text NOT NULL,
  demo_time_ms bigint, demo_tick bigint, time_basis text, round_number integer, round_time_ms bigint, round_time_basis text,
  recorded_at timestamptz, recorded_at_basis text, map text,
  actor_steam_id text, actor_handle text, actor_identity_status text,
  target_steam_id text, target_handle text, target_identity_status text,
  team text, player_class text, actor_context_basis text,
  x double precision, y double precision, z double precision, callout text, callout_basis text, location_basis text, location_xy_tick bigint, location_z_tick bigint, actor_is_world boolean NOT NULL DEFAULT false,
  participants jsonb NOT NULL DEFAULT '[]'::jsonb, environment_value text, environment_basis text, environment_confidence double precision, headshot boolean, assist_status text,
  PRIMARY KEY(gameplay_revision_id,event_id), UNIQUE(gameplay_revision_id,source_ordinal)
);
CREATE INDEX IF NOT EXISTS gameplay_events_time ON catalog.gameplay_events(gameplay_revision_id,demo_time_ms,source_ordinal);
CREATE INDEX IF NOT EXISTS gameplay_events_actor ON catalog.gameplay_events(actor_steam_id,gameplay_revision_id,demo_time_ms) WHERE actor_steam_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gameplay_events_target ON catalog.gameplay_events(target_steam_id,gameplay_revision_id,demo_time_ms) WHERE target_steam_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS clips_speaker_timeline ON catalog.clips(revision_id,steam_id,recorded_at,source_ordinal,clip_id);
CREATE INDEX IF NOT EXISTS clips_demo_timeline ON catalog.clips(revision_id,demo_time_ms,source_ordinal,clip_id);
CREATE OR REPLACE VIEW serve.gameplay_events AS
SELECT s.snapshot_id,g.demo_id,e.event_id,e.source_ordinal,e.kind,e.demo_time_ms,e.demo_tick,e.time_basis,e.round_number,e.round_time_ms,e.round_time_basis,e.recorded_at,e.recorded_at_basis,e.map,e.actor_steam_id,e.actor_handle,e.actor_identity_status,e.target_steam_id,e.target_handle,e.target_identity_status,e.team,e.player_class,e.actor_context_basis,e.x,e.y,e.z,e.callout,e.callout_basis,e.location_basis,e.location_xy_tick,e.location_z_tick,e.actor_is_world,e.participants,e.environment_value,e.environment_basis,e.environment_confidence,e.headshot,e.assist_status
FROM catalog.snapshots s
JOIN catalog.gameplay_revisions g ON g.valid_from <= s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to > s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id AND r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id)
JOIN catalog.gameplay_events e ON e.gameplay_revision_id=g.gameplay_revision_id
WHERE (s.expires_at IS NULL OR s.expires_at > now())
AND g.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
)
AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (
  (CASE WHEN e.kind IN ('player_death','player_feign_death') THEN e.target_identity_status IS NOT NULL AND (e.actor_identity_status IS NOT NULL OR e.actor_is_world) WHEN e.kind IN ('player_team','player_spawn','player_changeclass','player_chargedeployed','rocket_jump','rocket_jump_landed','sticky_jump','sticky_jump_landed') THEN e.actor_identity_status IS NOT NULL AND e.target_identity_status IS NULL AND NOT e.actor_is_world WHEN e.kind IN ('teamplay_round_start','teamplay_round_win') THEN e.actor_identity_status IS NULL AND e.target_identity_status IS NULL AND NOT e.actor_is_world AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.player_class IS NULL AND (e.actor_context_basis IS NULL OR e.actor_context_basis='game_event') AND e.environment_value IS NULL ELSE false END) AND
  (CASE WHEN jsonb_typeof(e.participants) <> 'array' THEN false WHEN e.kind IN ('player_death','player_feign_death') THEN (e.assist_status = 'none' AND jsonb_array_length(e.participants) = 0) OR (e.assist_status = 'present' AND jsonb_array_length(e.participants) = 1) ELSE jsonb_array_length(e.participants) = 0 END) AND
  (NOT e.actor_is_world OR (e.actor_identity_status IS NULL AND e.actor_steam_id IS NULL AND e.actor_handle IS NULL AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.environment_value IS NULL)) AND
  NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants) = 'array' THEN e.participants ELSE '[{}]'::jsonb END) p WHERE p->>'role' IS DISTINCT FROM 'assist' OR p->>'identity_status' IS DISTINCT FROM 'corroborated' OR CASE WHEN p->>'steam_id' ~ '^[1-9][0-9]{16}$' THEN (p->>'steam_id')::numeric NOT BETWEEN 76561197960265729 AND 76561202255233023 ELSE true END OR EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=p->>'steam_id')) AND
  ((e.actor_identity_status IS NULL AND e.actor_steam_id IS NULL AND e.actor_handle IS NULL) OR (e.actor_identity_status='corroborated' AND CASE WHEN e.actor_steam_id ~ '^[1-9][0-9]{16}$' THEN e.actor_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.actor_steam_id)))
  AND ((e.target_identity_status IS NULL AND e.target_steam_id IS NULL AND e.target_handle IS NULL) OR (e.target_identity_status='corroborated' AND CASE WHEN e.target_steam_id ~ '^[1-9][0-9]{16}$' THEN e.target_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.target_steam_id)))
));
REVOKE ALL ON catalog.gameplay_revisions,catalog.gameplay_events FROM PUBLIC;
REVOKE ALL ON serve.gameplay_events FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(7) ON CONFLICT DO NOTHING;
COMMIT;
