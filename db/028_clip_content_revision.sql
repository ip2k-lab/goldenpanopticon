BEGIN;
-- A transactionally committed identity for every source input used to select
-- historical clip metadata. Bulk publication runs with serving readers fenced.
CREATE TABLE catalog.clip_content_revision (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0)
);
INSERT INTO catalog.clip_content_revision(singleton) VALUES(true);
REVOKE ALL ON catalog.clip_content_revision FROM PUBLIC;
CREATE FUNCTION catalog.bump_clip_content_revision() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 UPDATE catalog.clip_content_revision SET revision=revision+1 WHERE singleton;
 IF NOT FOUND THEN RAISE EXCEPTION 'Clip content revision unavailable'; END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION catalog.bump_clip_content_revision() FROM PUBLIC;
DO $$
DECLARE relation regclass;
BEGIN
 FOREACH relation IN ARRAY ARRAY[
  'catalog.clips'::regclass,'catalog.revisions'::regclass,
  'catalog.snapshots'::regclass,'catalog.withdrawals'::regclass,
  'catalog.excluded_speakers'::regclass]
 LOOP
  EXECUTE format('CREATE TRIGGER clip_content_revision_changed
   AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %s FOR EACH STATEMENT
   EXECUTE FUNCTION catalog.bump_clip_content_revision()',relation);
 END LOOP;
END $$;
-- The receiver also attaches this trigger to private withdrawn-demo and media-clip inputs.
-- This view exposes no records and is usable only with the serving policy.
CREATE VIEW serve.clip_content_revision WITH(security_barrier=true) AS
 SELECT r.revision FROM catalog.clip_content_revision r
 WHERE r.singleton AND EXISTS(SELECT FROM serve.policy);
REVOKE ALL ON serve.clip_content_revision FROM PUBLIC;
COMMIT;
