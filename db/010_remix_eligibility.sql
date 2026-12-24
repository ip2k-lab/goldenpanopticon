-- Counts contain no cached policy decisions. They change atomically with words;
-- the public projection applies the same live privacy and history gates as 006.
BEGIN;
LOCK TABLE catalog.words, catalog.clips IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE IF NOT EXISTS catalog.remix_clip_eligibility (
  revision_id bigint NOT NULL,
  clip_id text NOT NULL,
  eligible_words bigint NOT NULL CHECK (eligible_words >= 0),
  PRIMARY KEY (revision_id, clip_id),
  FOREIGN KEY (revision_id, clip_id) REFERENCES catalog.clips(revision_id, clip_id) ON DELETE CASCADE ON UPDATE CASCADE
);
ALTER TABLE catalog.remix_clip_eligibility ADD COLUMN IF NOT EXISTS steam_id text;
ALTER TABLE catalog.remix_clip_eligibility ADD COLUMN IF NOT EXISTS speaker_name text;
ALTER TABLE catalog.remix_clip_eligibility ADD COLUMN IF NOT EXISTS identity_state text;
CREATE TABLE IF NOT EXISTS catalog.remix_clip_references (
  clip_id text PRIMARY KEY,
  revision_count bigint NOT NULL CHECK (revision_count >= 0)
);
CREATE INDEX IF NOT EXISTS remix_duplicate_clip_ids ON catalog.remix_clip_references(clip_id) WHERE revision_count>1;
REVOKE ALL ON catalog.remix_clip_eligibility, catalog.remix_clip_references FROM PUBLIC;
DELETE FROM catalog.remix_clip_eligibility;
INSERT INTO catalog.remix_clip_eligibility(revision_id,clip_id,eligible_words,steam_id,speaker_name,identity_state)
WITH counts AS (SELECT revision_id,clip_id,count(*) AS n FROM catalog.words WHERE alignment_status='aligned' AND sample_rate>0 AND start_sample>=0 AND end_sample>start_sample AND end_sample<=frame_count GROUP BY revision_id,clip_id)
SELECT c.revision_id,c.clip_id,coalesce(n,0),c.steam_id,c.speaker_name,c.identity_state FROM catalog.clips c LEFT JOIN counts USING(revision_id,clip_id);
DELETE FROM catalog.remix_clip_references;
INSERT INTO catalog.remix_clip_references SELECT clip_id,count(*) FROM catalog.clips GROUP BY clip_id;
CREATE OR REPLACE FUNCTION catalog.refresh_remix_clip_eligibility() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP IN ('DELETE','UPDATE') THEN
    UPDATE catalog.remix_clip_eligibility e SET eligible_words=e.eligible_words-d.n
    FROM (SELECT revision_id,clip_id,count(*) AS n FROM old_words WHERE alignment_status='aligned' AND sample_rate>0 AND start_sample>=0 AND end_sample>start_sample AND end_sample<=frame_count GROUP BY revision_id,clip_id) d
    WHERE e.revision_id=d.revision_id AND e.clip_id=d.clip_id;
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN
    UPDATE catalog.remix_clip_eligibility e SET eligible_words=e.eligible_words+d.n
    FROM (SELECT revision_id,clip_id,count(*) AS n FROM new_words WHERE alignment_status='aligned' AND sample_rate>0 AND start_sample>=0 AND end_sample>start_sample AND end_sample<=frame_count GROUP BY revision_id,clip_id) d
    WHERE e.revision_id=d.revision_id AND e.clip_id=d.clip_id;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION catalog.clear_remix_clip_eligibility() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='words' THEN
    UPDATE catalog.remix_clip_eligibility SET eligible_words=0 WHERE eligible_words<>0;
  ELSE
    DELETE FROM catalog.remix_clip_references;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION catalog.refresh_remix_clip_metadata() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP IN ('DELETE','UPDATE') THEN
    UPDATE catalog.remix_clip_references r SET revision_count=r.revision_count-d.n
    FROM (SELECT clip_id,count(*) AS n FROM old_clips GROUP BY clip_id) d WHERE r.clip_id=d.clip_id;
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN
    INSERT INTO catalog.remix_clip_references AS r
    SELECT clip_id,count(*) FROM new_clips GROUP BY clip_id
    ON CONFLICT (clip_id) DO UPDATE SET revision_count=r.revision_count+EXCLUDED.revision_count;
    INSERT INTO catalog.remix_clip_eligibility AS e(revision_id,clip_id,eligible_words,steam_id,speaker_name,identity_state)
    SELECT revision_id,clip_id,0,steam_id,speaker_name,identity_state FROM new_clips
    ON CONFLICT (revision_id,clip_id) DO UPDATE SET steam_id=EXCLUDED.steam_id,speaker_name=EXCLUDED.speaker_name,identity_state=EXCLUDED.identity_state;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION catalog.refresh_remix_clip_metadata() FROM PUBLIC;
DROP TRIGGER IF EXISTS remix_metadata_insert ON catalog.clips;
CREATE TRIGGER remix_metadata_insert AFTER INSERT ON catalog.clips REFERENCING NEW TABLE AS new_clips FOR EACH STATEMENT EXECUTE FUNCTION catalog.refresh_remix_clip_metadata();
DROP TRIGGER IF EXISTS remix_metadata_update ON catalog.clips;
CREATE TRIGGER remix_metadata_update AFTER UPDATE ON catalog.clips REFERENCING OLD TABLE AS old_clips NEW TABLE AS new_clips FOR EACH STATEMENT EXECUTE FUNCTION catalog.refresh_remix_clip_metadata();
DROP TRIGGER IF EXISTS remix_metadata_delete ON catalog.clips;
CREATE TRIGGER remix_metadata_delete AFTER DELETE ON catalog.clips REFERENCING OLD TABLE AS old_clips FOR EACH STATEMENT EXECUTE FUNCTION catalog.refresh_remix_clip_metadata();
DROP TRIGGER IF EXISTS remix_metadata_truncate ON catalog.clips;
CREATE TRIGGER remix_metadata_truncate AFTER TRUNCATE ON catalog.clips FOR EACH STATEMENT EXECUTE FUNCTION catalog.clear_remix_clip_eligibility();
REVOKE ALL ON FUNCTION catalog.refresh_remix_clip_eligibility(), catalog.clear_remix_clip_eligibility() FROM PUBLIC;
DROP TRIGGER IF EXISTS remix_eligible_insert ON catalog.words;
CREATE TRIGGER remix_eligible_insert AFTER INSERT ON catalog.words REFERENCING NEW TABLE AS new_words FOR EACH STATEMENT EXECUTE FUNCTION catalog.refresh_remix_clip_eligibility();
DROP TRIGGER IF EXISTS remix_eligible_update ON catalog.words;
CREATE TRIGGER remix_eligible_update AFTER UPDATE ON catalog.words REFERENCING OLD TABLE AS old_words NEW TABLE AS new_words FOR EACH STATEMENT EXECUTE FUNCTION catalog.refresh_remix_clip_eligibility();
DROP TRIGGER IF EXISTS remix_eligible_delete ON catalog.words;
CREATE TRIGGER remix_eligible_delete AFTER DELETE ON catalog.words REFERENCING OLD TABLE AS old_words FOR EACH STATEMENT EXECUTE FUNCTION catalog.refresh_remix_clip_eligibility();
DROP TRIGGER IF EXISTS remix_eligible_truncate ON catalog.words;
CREATE TRIGGER remix_eligible_truncate AFTER TRUNCATE ON catalog.words FOR EACH STATEMENT EXECUTE FUNCTION catalog.clear_remix_clip_eligibility();
CREATE OR REPLACE VIEW serve.remix_eligible_clips AS SELECT s.snapshot_id,c.clip_id,r.demo_id FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id) JOIN catalog.remix_clip_eligibility c ON c.revision_id=r.revision_id WHERE c.eligible_words>0 AND (s.expires_at IS NULL OR s.expires_at > now()) AND r.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION
  SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
) AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (c.identity_state = 'corroborated' AND CASE WHEN c.steam_id ~ '^[1-9][0-9]{16}$' THEN c.steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers e WHERE e.steam_id = c.steam_id)));
CREATE OR REPLACE VIEW serve.remix_speaker_counts AS SELECT s.snapshot_id,r.demo_id,c.steam_id,c.speaker_name,count(*)::bigint AS clip_count FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id) JOIN catalog.remix_clip_eligibility c ON c.revision_id=r.revision_id WHERE c.eligible_words>0 AND (s.expires_at IS NULL OR s.expires_at > now()) AND r.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION
  SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
) AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (c.identity_state = 'corroborated' AND CASE WHEN c.steam_id ~ '^[1-9][0-9]{16}$' THEN c.steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers e WHERE e.steam_id = c.steam_id))) GROUP BY s.snapshot_id,r.demo_id,c.steam_id,c.speaker_name;
CREATE OR REPLACE VIEW serve.remix_summary_status AS SELECT NOT EXISTS(SELECT FROM catalog.remix_clip_references WHERE revision_count>1) AS unambiguous;
INSERT INTO catalog.migrations(version) VALUES(10) ON CONFLICT DO NOTHING;
COMMIT;
