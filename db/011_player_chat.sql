BEGIN;
CREATE TABLE IF NOT EXISTS catalog.player_chat_revisions (
  chat_revision_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  demo_id text NOT NULL, digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  valid_from bigint NOT NULL REFERENCES catalog.snapshots, valid_to bigint REFERENCES catalog.snapshots,
  parser_revision text NOT NULL, generation bigint NOT NULL CHECK (generation > 0),
  speech_revision_id bigint NOT NULL REFERENCES catalog.revisions,
  UNIQUE(demo_id,digest,speech_revision_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_player_chat_revision ON catalog.player_chat_revisions(demo_id) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS player_chat_revision_snapshot ON catalog.player_chat_revisions(demo_id,valid_from,valid_to);
CREATE TABLE IF NOT EXISTS catalog.player_chat_entries (
  chat_revision_id bigint NOT NULL REFERENCES catalog.player_chat_revisions,
  chat_id text NOT NULL, source_ordinal integer NOT NULL CHECK (source_ordinal >= 0),
  demo_time_ms bigint, demo_tick bigint, round_number integer, round_time_ms bigint,
  recorded_at timestamptz, map text, steam_id text NOT NULL,
  handle text, channel text NOT NULL,
  is_dead boolean, text text NOT NULL,
  PRIMARY KEY(chat_revision_id,chat_id), UNIQUE(chat_revision_id,source_ordinal),
  CHECK (CASE WHEN steam_id ~ '^[1-9][0-9]{16}$' THEN steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END)
);
-- Permit a native player_say audience that the source cannot establish.
-- Replacing the named constraint also upgrades a previously applied pilot 011.
ALTER TABLE catalog.player_chat_entries DROP CONSTRAINT IF EXISTS player_chat_entries_channel_check;
ALTER TABLE catalog.player_chat_entries ADD CONSTRAINT player_chat_entries_channel_check
  CHECK (channel IN ('global','team','unknown'));
CREATE INDEX IF NOT EXISTS player_chat_sender_timeline ON catalog.player_chat_entries(steam_id,chat_revision_id,demo_time_ms,source_ordinal);
CREATE OR REPLACE VIEW serve.player_chat AS
SELECT s.snapshot_id,c.demo_id,e.chat_id,e.source_ordinal,e.demo_time_ms,e.demo_tick,e.round_number,e.round_time_ms,e.recorded_at,e.map,e.steam_id,e.handle,e.channel,e.is_dead,e.text
FROM catalog.snapshots s
JOIN catalog.player_chat_revisions c ON c.valid_from<=s.snapshot_id AND (c.valid_to IS NULL OR c.valid_to>s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=c.speech_revision_id AND r.demo_id=c.demo_id AND r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
JOIN catalog.player_chat_entries e ON e.chat_revision_id=c.chat_revision_id
WHERE (s.expires_at IS NULL OR s.expires_at>now())
AND c.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
)
AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.steam_id);
REVOKE ALL ON catalog.player_chat_revisions,catalog.player_chat_entries FROM PUBLIC;
REVOKE ALL ON serve.player_chat FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(11) ON CONFLICT DO NOTHING;
COMMIT;
