-- Run on the capture's administrative connection after importing its exported
-- snapshot. psql variable snapshot_id is the captured catalogue snapshot.
WITH candidates AS (
 SELECT demo_id FROM catalog.revisions WHERE valid_from<=:'snapshot_id'::bigint AND (valid_to IS NULL OR valid_to>:'snapshot_id'::bigint)
 UNION SELECT demo_id FROM catalog.gameplay_revisions WHERE valid_from<=:'snapshot_id'::bigint AND (valid_to IS NULL OR valid_to>:'snapshot_id'::bigint)
 UNION SELECT demo_id FROM catalog.player_event_revisions WHERE valid_from<=:'snapshot_id'::bigint AND (valid_to IS NULL OR valid_to>:'snapshot_id'::bigint)
 UNION SELECT demo_id FROM catalog.player_chat_revisions WHERE valid_from<=:'snapshot_id'::bigint AND (valid_to IS NULL OR valid_to>:'snapshot_id'::bigint)
), blocked AS (
 SELECT DISTINCT r.demo_id FROM catalog.revisions r JOIN catalog.clips c USING(revision_id)
 LEFT JOIN catalog.withdrawals w USING(clip_id) WHERE c.withdrawn OR w.clip_id IS NOT NULL
), positive AS (
 SELECT DISTINCT b.digest,b.binding_sha256,s.gameplay_revision_id,s.valid
 FROM catalog.authorized_condition_revisions b JOIN catalog.condition_revision_seals s USING(digest,binding_sha256)
)
SELECT jsonb_build_object('snapshot_id',s.snapshot_id::text,'policy_epoch',p.epoch::text,
 'candidates',(SELECT coalesce(jsonb_agg(demo_id ORDER BY demo_id COLLATE "C"),'[]'::jsonb) FROM (SELECT demo_id FROM candidates ORDER BY demo_id COLLATE "C" LIMIT 10001) c),
 'policy_inputs',jsonb_build_object(
  'excluded',(SELECT coalesce(jsonb_agg(steam_id ORDER BY steam_id COLLATE "C"),'[]'::jsonb) FROM catalog.excluded_speakers),
  'blocked',(SELECT coalesce(jsonb_agg(demo_id ORDER BY demo_id COLLATE "C"),'[]'::jsonb) FROM blocked),
  'bindings',(SELECT coalesce(jsonb_agg(jsonb_build_array(digest,binding_sha256,gameplay_revision_id::text,valid)
    ORDER BY digest COLLATE "C",binding_sha256 COLLATE "C",gameplay_revision_id,valid),'[]'::jsonb) FROM positive),
  'snapshot',jsonb_build_array(s.snapshot_id::text,CASE WHEN s.expires_at IS NULL THEN NULL WHEN NOT isfinite(s.expires_at) THEN s.expires_at::text
    ELSE to_char(s.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END)))
-- A restored receiver keeps the dump's catalogue epoch while its protected
-- policy overlay advances. Capture the actual serving epoch, never relabel it.
FROM catalog.snapshots s CROSS JOIN serve.policy p
WHERE s.snapshot_id=:'snapshot_id'::bigint AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp());
