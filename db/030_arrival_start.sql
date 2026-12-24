-- Arrival-anchored start for transmissions after a timing discontinuity
-- The publisher writes every clock of such a
-- clip as NULL, because the extractor's FIFO start after an unknown gap is not
-- established. Its first voice packet's demo tick is still known, so the clip
-- gets a separate start at that packet's arrival, on the same 24 kHz demo
-- sample axis as demo_start_sample:
--   arrival_start_sample = floor(native[0].demo_tick * interval_per_tick * sample_rate + 0.5)
-- This is the extractor's own arrival formula (extractor/src/lib.rs, the
-- arrival of a packet before the per-speaker FIFO). arrival_start_basis names
-- it. demo_start_sample, demo_time_ms and the word clocks stay NULL for these
-- clips; consumers that need an exact clock are unchanged.
BEGIN;
ALTER TABLE catalog.clips ADD COLUMN IF NOT EXISTS arrival_start_sample bigint;
ALTER TABLE catalog.clips ADD COLUMN IF NOT EXISTS arrival_start_basis text;
ALTER TABLE catalog.clips DROP CONSTRAINT IF EXISTS clips_arrival_start;
ALTER TABLE catalog.clips ADD CONSTRAINT clips_arrival_start CHECK (
  (arrival_start_sample IS NULL AND arrival_start_basis IS NULL)
  OR (arrival_start_sample IS NOT NULL AND arrival_start_sample >= 0
      AND arrival_start_basis IS NOT NULL AND arrival_start_basis = 'first_packet_arrival_tick'
      AND demo_start_sample IS NULL
      AND quality IS NOT NULL AND quality LIKE 'timing_uncertain%'));
-- Existing marked clips, across every retained revision. The inputs are the
-- transmission the publisher stored in catalog.clips.source and the
-- manifest's interval_per_tick. Clips whose stored inputs are missing keep
-- NULL, as the publisher writes them. Inputs outside this backfill's range also
-- keep NULL rather than fail the migration: a tick above 2^32-1 or a product at
-- or above 2^53 (both rejected by the publisher too), and a rate of 10^9 or more
-- or an interval outside [1e-9, 1] s (no extractor manifest carries either).
--
-- The new columns are not an input to any screenplay source-order seal: a seal
-- binds the order entries and the speech revision, and neither changes here.
-- db/024's statement trigger would still invalidate every seal whose speech
-- revision has a marked clip, and an invalidated seal cannot be revived or
-- resealed from the same inputs. So this one UPDATE runs with that trigger
-- disabled, inside this transaction, and re-enables it before COMMIT. Every
-- other trigger on catalog.clips (publish lock, remix metadata, the cloud's
-- clip content revision) still fires.
ALTER TABLE catalog.clips DISABLE TRIGGER screenplay_order_invalidate_update;
-- Every cast sits in a CASE branch whose condition has already checked its
-- input, because PostgreSQL does not promise an evaluation order for AND terms.
WITH intervals AS MATERIALIZED (
  SELECT revision_id,
         CASE WHEN jsonb_typeof(manifest->'source'->'interval_per_tick') = 'number' THEN
           CASE WHEN (manifest->'source'->'interval_per_tick')::numeric >= 1e-9
                 AND (manifest->'source'->'interval_per_tick')::numeric <= 1
                THEN (manifest->'source'->>'interval_per_tick')::float8 END END AS ipt
  FROM catalog.revisions
), inputs AS (
  SELECT c.revision_id, c.clip_id, i.ipt,
         CASE WHEN jsonb_typeof(c.source->'transmission'->'native'->0->'demo_tick') = 'number'
               AND (c.source->'transmission'->'native'->0->>'demo_tick') ~ '^[0-9]{1,10}$' THEN
           CASE WHEN (c.source->'transmission'->'native'->0->>'demo_tick')::bigint <= 4294967295
                THEN (c.source->'transmission'->'native'->0->>'demo_tick')::float8 END END AS tick,
         CASE WHEN jsonb_typeof(c.source->'transmission'->'sample_rate') = 'number'
                AND (c.source->'transmission'->>'sample_rate') ~ '^[1-9][0-9]{0,8}$'
              THEN (c.source->'transmission'->>'sample_rate')::float8 END AS rate
  FROM catalog.clips c JOIN intervals i USING (revision_id)
  WHERE c.quality LIKE 'timing_uncertain%' AND c.demo_start_sample IS NULL
), computed AS (
  SELECT revision_id, clip_id, floor(tick * ipt * rate + 0.5) AS sample
  FROM inputs WHERE tick IS NOT NULL AND ipt IS NOT NULL AND rate IS NOT NULL
)
UPDATE catalog.clips c
SET arrival_start_sample = x.sample::bigint,
    arrival_start_basis = 'first_packet_arrival_tick'
FROM computed x
WHERE c.revision_id = x.revision_id AND c.clip_id = x.clip_id
  AND x.sample < 9007199254740992
  AND (c.arrival_start_sample IS DISTINCT FROM x.sample::bigint
       OR c.arrival_start_basis IS DISTINCT FROM 'first_packet_arrival_tick');
ALTER TABLE catalog.clips ENABLE TRIGGER screenplay_order_invalidate_update;
-- Columns are appended at the end; the predicate is db/006's, unchanged.
CREATE OR REPLACE VIEW serve.clips AS SELECT s.snapshot_id,c.clip_id,c.speaker_name,c.steam_id,c.recorded_at,c.round_time_ms,c.transcript,c.audio_path,c.duration_ms,c.audio_bytes,c.audio_sha256,r.demo_id,c.map,c.round_number,c.demo_time_ms,c.identity_state,c.quality,c.source_ordinal,c.recorded_at_basis,c.round_time_basis,c.speaker_first_seen_handle,c.speaker_first_seen_steam_id,c.demo_start_sample,c.pcm_sample_rate,c.pcm_frame_count,c.arrival_start_sample,c.arrival_start_basis FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id) JOIN catalog.clips c ON c.revision_id=r.revision_id WHERE (s.expires_at IS NULL OR s.expires_at > now()) AND r.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION
  SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
) AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (c.identity_state = 'corroborated' AND CASE WHEN c.steam_id ~ '^[1-9][0-9]{16}$' THEN c.steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers e WHERE e.steam_id = c.steam_id)));
INSERT INTO catalog.migrations(version) VALUES (30) ON CONFLICT DO NOTHING;
COMMIT;
