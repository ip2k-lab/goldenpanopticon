-- Exact recorded death-callback weapon descriptors; absent provenance stays null.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
ALTER TABLE catalog.gameplay_events ADD COLUMN IF NOT EXISTS weapon_log_classname text;
ALTER TABLE catalog.gameplay_events ADD COLUMN IF NOT EXISTS weapon_icon text;
ALTER TABLE catalog.gameplay_events ADD COLUMN IF NOT EXISTS weapon_def_index integer;
ALTER TABLE catalog.gameplay_events DROP CONSTRAINT IF EXISTS gameplay_weapon_descriptor_check;
ALTER TABLE catalog.gameplay_events ADD CONSTRAINT gameplay_weapon_descriptor_check CHECK (
  (weapon_log_classname IS NULL OR (kind IN ('player_death','player_feign_death') AND weapon_log_classname ~ '^[A-Za-z0-9_]{1,96}$'))
  AND (weapon_icon IS NULL OR (kind IN ('player_death','player_feign_death') AND weapon_icon ~ '^[A-Za-z0-9_]{1,96}$'))
  AND (weapon_def_index IS NULL OR (kind IN ('player_death','player_feign_death') AND weapon_def_index BETWEEN 0 AND 65534))
);
CREATE OR REPLACE VIEW serve.gameplay_weapon_details WITH (security_barrier=true) AS
SELECT v.snapshot_id,v.demo_id,v.event_id,e.weapon_log_classname,e.weapon_icon,e.weapon_def_index
FROM serve.gameplay_events v
JOIN catalog.gameplay_revisions g ON g.demo_id=v.demo_id AND g.valid_from<=v.snapshot_id
  AND (g.valid_to IS NULL OR g.valid_to>v.snapshot_id)
JOIN catalog.gameplay_events e ON e.gameplay_revision_id=g.gameplay_revision_id AND e.event_id=v.event_id
WHERE v.kind IN ('player_death','player_feign_death');
REVOKE ALL ON serve.gameplay_weapon_details FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES (20) ON CONFLICT DO NOTHING;
COMMIT;
