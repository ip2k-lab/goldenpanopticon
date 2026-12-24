BEGIN;
-- A producer can emit the same content again after a newer input revision.
-- Preserve each accepted generation as a distinct immutable catalog revision.
ALTER TABLE catalog.map_context_revisions
  DROP CONSTRAINT map_context_revisions_demo_id_digest_gameplay_revision_id_key,
  ADD CONSTRAINT map_context_revision_content_generation_key
    UNIQUE (demo_id, digest, gameplay_revision_id, context_generation);
INSERT INTO catalog.migrations(version) VALUES (23) ON CONFLICT DO NOTHING;
COMMIT;
