-- Home Lines lists the newest spoken line first across every page.
-- The order is recorded_at DESC NULLS LAST, demo_time_ms DESC NULLS LAST,
-- clip_id DESC. NULLs map to the lowest sentinel of each type, so the
-- keyset cursor is one NULL-free row comparison and a backward scan of
-- this index stops at the page limit through serve.clips. The expressions
-- must match NEWEST_AT/NEWEST_OFFSET in apps/api/src/catalog.ts exactly.
-- revision_id is not part of the key: the walk is global, and serve.clips
-- checks each row's revision against the snapshot by primary key.
BEGIN;
CREATE INDEX IF NOT EXISTS clips_newest ON catalog.clips (
  (coalesce(recorded_at, '-infinity'::timestamptz)),
  (coalesce(demo_time_ms, '-9223372036854775808'::bigint)),
  clip_id);
-- Expression indexes have no statistics until analyzed.
ANALYZE catalog.clips;
INSERT INTO catalog.migrations(version) VALUES (29) ON CONFLICT DO NOTHING;
COMMIT;
