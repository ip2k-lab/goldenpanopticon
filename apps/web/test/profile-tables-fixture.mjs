// Invented identities and text only; never query a serving catalog.
export const actorId = '76561197960265729';
export const stamp = '2026-01-01T00:30:00.000Z';
export function profileFixture(offset = 0, aliasOffset = 0) {
  return {
    steam_id: actorId, snapshot: '1', latest_name: 'Synthetic actor',
    first_seen: { name: 'Synthetic actor', recorded_at: stamp },
    clip_count: 1234, session_count: 51, alias_count: 26,
    offset, alias_offset: aliasOffset, next_offset: offset ? null : 50,
    next_alias_offset: aliasOffset ? null : 25,
    sessions: offset ? [] : [
      { demo_id: 'synthetic-demo', map: 'cp_' + 'synthetic'.repeat(12), recorded_at: stamp, clip_count: 1234,
        transcript_href: `#transcript?demoId=synthetic-demo&highlightSteamId=${actorId}` },
      { demo_id: 'synthetic-unknown', map: null, recorded_at: null, clip_count: 0,
        transcript_href: `#transcript?demoId=synthetic-unknown&highlightSteamId=${actorId}` },
    ],
    aliases: aliasOffset ? [] : [
      { name: 'Synthetic'.repeat(20), session_count: 51, clip_count: 1234 },
      { name: '<synthetic escaped alias>', session_count: 1, clip_count: 0 },
    ],
  };
}
export const lines = [actorId, '76561197960265730'].map((steam_id, index) => ({
  clip_id: `synthetic-${index}`, demo_id: 'synthetic-demo', steam_id,
  speaker_name: 'Synthetic actor', transcript: 'Synthetic dialogue.', recorded_at: stamp,
  demo_time_ms: index * 1000, round_time_ms: null, source_ordinal: index,
  audio_url: '/synthetic.wav', words: [], map: 'cp_synthetic',
}));
