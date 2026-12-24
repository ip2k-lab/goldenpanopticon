-- Observed demo roster, indexed per immutable speech revision. Access is
-- always mediated by the current snapshot and the existing visibility view.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
CREATE TABLE IF NOT EXISTS catalog.session_roster (
 revision_id bigint NOT NULL REFERENCES catalog.revisions(revision_id) ON DELETE CASCADE,
 steam_id text NOT NULL,
 first_seen_handle text NOT NULL,
 PRIMARY KEY (revision_id,steam_id)
);
REVOKE ALL ON catalog.session_roster FROM PUBLIC;
CREATE OR REPLACE FUNCTION catalog.sync_session_roster()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM catalog.session_roster WHERE revision_id=NEW.revision_id;
 INSERT INTO catalog.session_roster(revision_id,steam_id,first_seen_handle)
 SELECT DISTINCT ON (p->>'steam_id') NEW.revision_id,p->>'steam_id',p->>'first_seen_handle'
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.manifest->'speakers')='array'
   THEN NEW.manifest->'speakers' ELSE '[]'::jsonb END) WITH ORDINALITY AS a(p,ord)
 WHERE jsonb_typeof(p->'steam_id')='string' AND jsonb_typeof(p->'first_seen_handle')='string'
 AND CASE WHEN p->>'steam_id' ~ '^[1-9][0-9]{16}$'
   THEN (p->>'steam_id')::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END
 ORDER BY p->>'steam_id',ord;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION catalog.sync_session_roster() FROM PUBLIC;
DROP TRIGGER IF EXISTS sync_session_roster ON catalog.revisions;
CREATE TRIGGER sync_session_roster AFTER INSERT OR UPDATE OF manifest ON catalog.revisions
 FOR EACH ROW EXECUTE FUNCTION catalog.sync_session_roster();
INSERT INTO catalog.session_roster(revision_id,steam_id,first_seen_handle)
SELECT DISTINCT ON (r.revision_id,p->>'steam_id') r.revision_id,p->>'steam_id',p->>'first_seen_handle'
FROM catalog.revisions r CROSS JOIN LATERAL jsonb_array_elements(
 CASE WHEN jsonb_typeof(r.manifest->'speakers')='array' THEN r.manifest->'speakers' ELSE '[]'::jsonb END
) WITH ORDINALITY AS a(p,ord)
WHERE jsonb_typeof(p->'steam_id')='string' AND jsonb_typeof(p->'first_seen_handle')='string'
 AND CASE WHEN p->>'steam_id' ~ '^[1-9][0-9]{16}$'
 THEN (p->>'steam_id')::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END
ORDER BY r.revision_id,p->>'steam_id',ord ON CONFLICT DO NOTHING;
CREATE OR REPLACE VIEW serve.session_roster WITH (security_barrier=true) AS
SELECT s.snapshot_id,r.demo_id,p.steam_id,p.first_seen_handle
FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from<=s.snapshot_id
 AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
JOIN catalog.session_roster p ON p.revision_id=r.revision_id
WHERE (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
 AND NOT EXISTS (SELECT FROM catalog.excluded_speakers e WHERE e.steam_id=p.steam_id)
 AND EXISTS (SELECT FROM serve.clips c WHERE c.snapshot_id=s.snapshot_id AND c.demo_id=r.demo_id);
REVOKE ALL ON serve.session_roster FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(18) ON CONFLICT DO NOTHING;
COMMIT;
