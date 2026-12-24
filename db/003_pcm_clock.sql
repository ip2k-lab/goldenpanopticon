BEGIN;
ALTER TABLE catalog.clips ADD COLUMN IF NOT EXISTS demo_start_sample bigint;
ALTER TABLE catalog.clips ADD COLUMN IF NOT EXISTS pcm_sample_rate integer;
ALTER TABLE catalog.clips ADD COLUMN IF NOT EXISTS pcm_frame_count bigint;
CREATE OR REPLACE VIEW serve.clips AS SELECT s.snapshot_id,c.clip_id,c.speaker_name,c.steam_id,c.recorded_at,c.round_time_ms,c.transcript,c.audio_path,c.duration_ms,c.audio_bytes,c.audio_sha256,r.demo_id,c.map,c.round_number,c.demo_time_ms,c.identity_state,c.quality,c.source_ordinal,c.recorded_at_basis,c.round_time_basis,c.speaker_first_seen_handle,c.speaker_first_seen_steam_id,c.demo_start_sample,c.pcm_sample_rate,c.pcm_frame_count FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id) JOIN catalog.clips c ON c.revision_id=r.revision_id WHERE (s.expires_at IS NULL OR s.expires_at > now()) AND NOT c.withdrawn AND NOT EXISTS (SELECT 1 FROM catalog.withdrawals w WHERE w.clip_id=c.clip_id);
INSERT INTO catalog.migrations(version) VALUES (3) ON CONFLICT DO NOTHING;
COMMIT;
