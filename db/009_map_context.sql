BEGIN;
CREATE TABLE IF NOT EXISTS catalog.map_context_revisions (
  context_revision_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  demo_id text NOT NULL, digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  context_generation bigint NOT NULL CHECK (context_generation > 0),
  gameplay_revision_id bigint NOT NULL REFERENCES catalog.gameplay_revisions,
  valid_from bigint NOT NULL REFERENCES catalog.snapshots, valid_to bigint REFERENCES catalog.snapshots,
  method_revision text NOT NULL CHECK (method_revision='bsp-world-rays-v1'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  bsp_sha256 text CHECK (bsp_sha256 ~ '^[a-f0-9]{64}$'),
  map_hash_hex text CHECK (map_hash_hex ~ '^[a-f0-9]{32}$'),
  entity_lump_sha256 text CHECK (entity_lump_sha256 ~ '^[a-f0-9]{64}$'),
  bsp_version integer CHECK (bsp_version=20), map_revision integer CHECK (map_revision>=0),
  CHECK ((bsp_sha256 IS NULL AND map_hash_hex IS NULL AND entity_lump_sha256 IS NULL AND bsp_version IS NULL AND map_revision IS NULL)
    OR (bsp_sha256 IS NOT NULL AND map_hash_hex IS NOT NULL AND entity_lump_sha256 IS NOT NULL AND bsp_version IS NOT NULL AND map_revision IS NOT NULL)),
  UNIQUE(context_revision_id,gameplay_revision_id), UNIQUE(demo_id,digest,gameplay_revision_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_map_context_revision ON catalog.map_context_revisions(demo_id) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS map_context_revision_snapshot ON catalog.map_context_revisions(gameplay_revision_id,valid_from,valid_to);
CREATE TABLE IF NOT EXISTS catalog.map_context_events (
  context_revision_id bigint NOT NULL, gameplay_revision_id bigint NOT NULL, event_id text NOT NULL,
  environment_value text NOT NULL CHECK (environment_value IN ('INT','EXT')),
  environment_confidence double precision NOT NULL CHECK (environment_confidence BETWEEN 0 AND 1),
  landmark_index integer CHECK (landmark_index BETWEEN 0 AND 7),
  landmark_distance_units double precision CHECK (landmark_distance_units BETWEEN 0 AND 384),
  landmark_confidence double precision CHECK (landmark_confidence BETWEEN 0 AND 0.55),
  evidence_rule text NOT NULL CHECK (evidence_rule IN ('direct_overhead_sky','roof_and_eight_blocked_diagonals','covered_open_sides','roof_with_limited_sky_openings')),
  sky_rays integer NOT NULL CHECK (sky_rays BETWEEN 0 AND 9), blocked_rays integer NOT NULL CHECK (blocked_rays BETWEEN 0 AND 9),
  missing_rays integer NOT NULL CHECK (missing_rays BETWEEN 0 AND 9),
  floor_distance_units double precision NOT NULL CHECK (floor_distance_units BETWEEN 0 AND 304),
  CHECK (sky_rays+blocked_rays+missing_rays=9),
  CHECK ((landmark_index IS NULL AND landmark_distance_units IS NULL AND landmark_confidence IS NULL)
    OR (landmark_index IS NOT NULL AND landmark_distance_units IS NOT NULL AND landmark_confidence IS NOT NULL)),
  PRIMARY KEY(context_revision_id,event_id),
  FOREIGN KEY(context_revision_id,gameplay_revision_id) REFERENCES catalog.map_context_revisions(context_revision_id,gameplay_revision_id),
  FOREIGN KEY(gameplay_revision_id,event_id) REFERENCES catalog.gameplay_events(gameplay_revision_id,event_id)
);
-- All context reads pass through the existing snapshot, speech, withdrawal and
-- actor/target/assist completeness + exclusion gates. Never expose the base tables.
CREATE OR REPLACE VIEW serve.gameplay_map_context AS
SELECT e.snapshot_id,e.demo_id,e.event_id,c.context_generation,g.generation AS gameplay_generation,
  c.method_revision,c.bsp_sha256,c.map_hash_hex,'source_lumps_1_63_md5_empirical'::text AS map_hash_algorithm,
  c.entity_lump_sha256,false AS entity_lump_authenticated,c.bsp_version,c.map_revision,
  m.environment_value,'actor_bsp_geometry'::text AS environment_basis,m.environment_confidence,
  CASE WHEN m.landmark_index IS NOT NULL THEN 'control_point'::text END AS landmark_kind,
  m.landmark_index,CASE WHEN m.landmark_index IS NOT NULL THEN 'actor_bsp_landmark'::text END AS landmark_basis,
  m.landmark_distance_units,m.landmark_confidence,
  CASE WHEN m.landmark_index IS NOT NULL THEN true END AS landmark_line_of_sight,
  m.evidence_rule,m.sky_rays,m.blocked_rays,m.missing_rays,m.floor_distance_units,
  'static_world_brushes'::text AS trace_scope,'estimated'::text AS context_status
FROM catalog.map_context_revisions c
JOIN catalog.gameplay_revisions g ON g.gameplay_revision_id=c.gameplay_revision_id AND g.demo_id=c.demo_id
JOIN catalog.map_context_events m ON m.context_revision_id=c.context_revision_id AND m.gameplay_revision_id=g.gameplay_revision_id
JOIN serve.gameplay_events e ON e.demo_id=c.demo_id AND e.event_id=m.event_id
  AND g.valid_from<=e.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>e.snapshot_id)
WHERE c.valid_from<=e.snapshot_id AND (c.valid_to IS NULL OR c.valid_to>e.snapshot_id)
  AND c.bsp_sha256 IS NOT NULL AND e.actor_identity_status IS NOT NULL AND NOT e.actor_is_world
  AND e.location_basis='player_entity_sendprops' AND e.x IS NOT NULL AND e.y IS NOT NULL AND e.z IS NOT NULL;
REVOKE ALL ON TABLE catalog.map_context_revisions,catalog.map_context_events FROM PUBLIC;
REVOKE ALL ON TABLE serve.gameplay_map_context FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(9) ON CONFLICT DO NOTHING;
COMMIT;
