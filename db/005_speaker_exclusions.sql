BEGIN;
CREATE TABLE IF NOT EXISTS catalog.excluded_speakers (steam_id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS catalog.privacy_policy (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), epoch bigint NOT NULL DEFAULT 0);
INSERT INTO catalog.privacy_policy(singleton) VALUES(true) ON CONFLICT DO NOTHING;
REVOKE ALL ON catalog.excluded_speakers, catalog.privacy_policy FROM PUBLIC;
CREATE OR REPLACE FUNCTION catalog.bump_privacy_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE catalog.privacy_policy SET epoch=epoch+1 WHERE singleton;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS exclusions_policy_epoch ON catalog.excluded_speakers;
CREATE TRIGGER exclusions_policy_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog.excluded_speakers FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
DROP TRIGGER IF EXISTS withdrawals_policy_epoch ON catalog.withdrawals;
CREATE TRIGGER withdrawals_policy_epoch AFTER INSERT OR UPDATE OR DELETE ON catalog.withdrawals FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
DROP TRIGGER IF EXISTS clip_withdrawn_policy_epoch ON catalog.clips;
CREATE TRIGGER clip_withdrawn_policy_epoch AFTER UPDATE OF withdrawn ON catalog.clips FOR EACH STATEMENT EXECUTE FUNCTION catalog.bump_privacy_epoch();
CREATE OR REPLACE VIEW serve.policy AS SELECT epoch FROM catalog.privacy_policy WHERE singleton;
REVOKE ALL ON serve.policy FROM PUBLIC;
CREATE OR REPLACE VIEW serve.clips AS SELECT s.snapshot_id,c.clip_id,c.speaker_name,c.steam_id,c.recorded_at,c.round_time_ms,c.transcript,c.audio_path,c.duration_ms,c.audio_bytes,c.audio_sha256,r.demo_id,c.map,c.round_number,c.demo_time_ms,c.identity_state,c.quality,c.source_ordinal,c.recorded_at_basis,c.round_time_basis,c.speaker_first_seen_handle,c.speaker_first_seen_steam_id,c.demo_start_sample,c.pcm_sample_rate,c.pcm_frame_count FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id) JOIN catalog.clips c ON c.revision_id=r.revision_id WHERE (s.expires_at IS NULL OR s.expires_at > now()) AND NOT EXISTS (SELECT 1 FROM catalog.revisions wr JOIN catalog.clips wc ON wc.revision_id=wr.revision_id LEFT JOIN catalog.withdrawals x ON x.clip_id=wc.clip_id WHERE wr.demo_id=r.demo_id AND (wc.withdrawn OR x.clip_id IS NOT NULL)) AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (c.identity_state = 'corroborated' AND CASE WHEN c.steam_id ~ '^[1-9][0-9]{16}$' THEN c.steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers e WHERE e.steam_id = c.steam_id)));
CREATE OR REPLACE VIEW serve.words AS SELECT s.snapshot_id,w.clip_id,w.word_index,w.text,w.start_ms,w.end_ms,w.demo_time_ms,w.round_time_ms,w.recorded_at,w.recorded_at_basis,w.round_time_basis,w.start_sample,w.end_sample,w.sample_rate,w.frame_count,w.alignment_status,w.alignment_method,w.alignment_revision,w.alignment_confidence,w.demo_end_time_ms,w.round_end_time_ms,w.time_basis FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id) JOIN catalog.words w ON w.revision_id=r.revision_id JOIN catalog.clips c ON c.revision_id=w.revision_id AND c.clip_id=w.clip_id WHERE (s.expires_at IS NULL OR s.expires_at > now()) AND NOT EXISTS (SELECT 1 FROM catalog.revisions wr JOIN catalog.clips wc ON wc.revision_id=wr.revision_id LEFT JOIN catalog.withdrawals x ON x.clip_id=wc.clip_id WHERE wr.demo_id=r.demo_id AND (wc.withdrawn OR x.clip_id IS NOT NULL)) AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (c.identity_state = 'corroborated' AND CASE WHEN c.steam_id ~ '^[1-9][0-9]{16}$' THEN c.steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers e WHERE e.steam_id = c.steam_id)));
INSERT INTO catalog.migrations(version) VALUES(5) ON CONFLICT DO NOTHING;
COMMIT;
