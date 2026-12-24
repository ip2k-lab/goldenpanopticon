WITH s AS (SELECT snapshot_id FROM catalog.snapshots
 WHERE snapshot_id=(SELECT max(snapshot_id) FROM catalog.snapshots) AND (expires_at IS NULL OR expires_at>now())),
d AS (SELECT x.demo_id FROM catalog.revisions x, s WHERE x.valid_from<=s.snapshot_id AND (x.valid_to IS NULL OR x.valid_to>s.snapshot_id)
 UNION SELECT x.demo_id FROM catalog.gameplay_revisions x, s WHERE x.valid_from<=s.snapshot_id AND (x.valid_to IS NULL OR x.valid_to>s.snapshot_id)
 UNION SELECT x.demo_id FROM catalog.player_event_revisions x, s WHERE x.valid_from<=s.snapshot_id AND (x.valid_to IS NULL OR x.valid_to>s.snapshot_id)
 UNION SELECT x.demo_id FROM catalog.player_chat_revisions x, s WHERE x.valid_from<=s.snapshot_id AND (x.valid_to IS NULL OR x.valid_to>s.snapshot_id))
SELECT coalesce(json_agg(demo_id ORDER BY demo_id),'[]') FROM d WHERE demo_id ~ '^[a-f0-9]{64}$'
 AND demo_id NOT IN (SELECT DISTINCT r.demo_id FROM catalog.revisions r JOIN catalog.clips c USING (revision_id)
  LEFT JOIN catalog.withdrawals w USING (clip_id) WHERE c.withdrawn OR w.clip_id IS NOT NULL)