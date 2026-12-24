/** Synthetic browser test surface; no owner recordings or identities. */
import { createApp, h, ref } from "vue";
import CartToaster from "./src/CartToaster.vue";
import TranscriptReader from "./src/TranscriptReader.vue";
import Mememelder from "./src/Mememelder.vue";
import SpeakerProfile from "./src/SpeakerProfile.vue";
import "./src/style.css";
import "./src/remix.css";
const texts = [
  ["Alpha", "bravo", "charlie"],
  ["Delta", "echo", "echo", "untimed"],
];
const page = {
  token: "synthetic-test-token",
  snapshot: "1",
  expires: "2099-01-01",
  scope: {},
  next: "synthetic-next",
  previous: null,
  lines: texts.map((tokens, i) => ({
    clip_id: "synthetic-" + i,
    speaker_name: "Synthetic speaker " + (i + 1),
    steam_id: "7656119800000000" + (i + 1),
    demo_id: "synthetic-demo",
    transcript: tokens.join(" "),
    recorded_at: "2026-01-02T12:00:00Z",
    recorded_at_basis: "demo_listing",
    map: "cp_synthetic",
    demo_time_ms: 65000 + i * 5000,
    round_time_ms: null,
    source_ordinal: i,
    audio_url: "/synthetic-audio.wav",
    words: tokens.map((text, word_index) => ({
      text,
      word_index,
      start_sample: word_index * 2205,
      end_sample: (word_index + 1) * 2205,
      sample_rate: 22050,
      playable: text !== "untimed",
      boundary_status: text === "untimed" ? "unaligned" : "exact",
      start_seconds: null,
    })),
  })),
};
const pcm = new ArrayBuffer(44 + 22050 * 2);
const view = new DataView(pcm);
const str = (offset: number, value: string) =>
  [...value].forEach((char, i) =>
    view.setUint8(offset + i, char.charCodeAt(0)),
  );
str(0, "RIFF");
view.setUint32(4, pcm.byteLength - 8, true);
str(8, "WAVEfmt ");
view.setUint32(16, 16, true);
view.setUint16(20, 1, true);
view.setUint16(22, 1, true);
view.setUint32(24, 22050, true);
view.setUint32(28, 44100, true);
view.setUint16(32, 2, true);
view.setUint16(34, 16, true);
str(36, "data");
view.setUint32(40, pcm.byteLength - 44, true);
const audioBlob = new Blob([pcm], { type: "audio/wav" });
for (const line of page.lines) line.audio_url = URL.createObjectURL(audioBlob);
window.addEventListener("unload", () => {
  for (const line of page.lines) URL.revokeObjectURL(line.audio_url);
});
const originalFetch = window.fetch;
let failLookupOnce = true;
let failTranscriptOnce = new URLSearchParams(location.search).has("fail");
window.fetch = async (input, options) => {
  const url = String(input);
  if (url.includes("/api/mememelder/speakers?")) {
    if (failLookupOnce) { failLookupOnce = false; return Response.json({ error: "synthetic failure" }, { status: 503 }); }
    return Response.json({ snapshot: "1", speakers: [{ steamid: "76561198000000002", name: "Synthetic speaker 2", clip_count: 2 }] });
  }
  if (url.includes("/api/transcript/selection")) {
    (window as unknown as { testSelection: unknown }).testSelection =
      JSON.parse(options?.body as string);
    return new Response(pcm, { headers: { "Content-Type": "audio/wav" } });
  }
  if (url.includes("/api/speakers/") && url.includes("/avatar"))
    return new Response(null, { status: 404 });
  if (url.includes("/api/speakers/") && url.includes("/words"))
    return Response.json({
      token: page.token,
      snapshot: page.snapshot,
      words: [
        { token: "echo", count: 2 },
        { token: "delta", count: 1 },
      ],
      totalTokens: 4,
      distinctTokens: 3,
    });
  if (url.includes("/api/speakers/") && url.includes("/occurrences"))
    return Response.json({
      ...page,
      next: null,
      occurrences: [1, 2].map((word_index) => ({
        occurrence_id: "synthetic-1:" + word_index,
        token_index: word_index,
        word_index,
        token: "echo",
        text: "echo",
        start: 6 + (word_index - 1) * 5,
        end: 10 + (word_index - 1) * 5,
        line: page.lines[1],
        playable: true,
        start_seconds: word_index / 10,
        timing_basis: "native_samples",
      })),
    });
  if (url.includes("/api/speakers/") && url.includes("/voice")) {
    const params = new URL(url, location.origin).searchParams;
    (window as unknown as { recentRequests: string[] }).recentRequests ??= [];
    (window as unknown as { recentRequests: string[] }).recentRequests.push(url);
    const second = params.get("cursor") === "next-cursor";
    return Response.json({ ...page, next: second ? null : "next-cursor", previous: second ? "prev-cursor" : null,
      lines: [{...page.lines[1], clip_id: second ? "synthetic-second" : "synthetic-1", audio_url: "/api/clips/" + (second ? "synthetic-second" : "synthetic-1") + "/audio?token=voice-token"}] });
  }
  if (url.includes("/api/speakers/"))
    return Response.json({
      steam_id: "76561198000000002",
      steam_url: "",
      eotl_stats_url: "https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321",
      snapshot: "1", latest_name: "Synthetic speaker 2", offset: 0, alias_offset: 0, next_alias_offset: null,
      first_seen: {
        name: "Synthetic speaker 2",
        steam_id: "76561198000000002",
        recorded_at: page.lines[0].recorded_at,
        basis: "demo_listing",
      },
      clip_count: 2,
      session_count: 1,
      alias_count: 1,
      aliases: [{name: "Synthetic speaker 2", clip_count: 2, session_count: 1}],
      sessions: [{demo_id: "synthetic-demo", map: "cp_synthetic", recorded_at: page.lines[0].recorded_at, clip_count: 2, transcript_href: "#transcript?demoId=synthetic-demo&highlightSteamId=76561198000000002"}],
      next_offset: null,
    });
  if (url.includes("/api/screenplay?")) {
    if (failTranscriptOnce) { failTranscriptOnce = false; return Response.json({ error: "synthetic unavailable" }, { status: 503 }); }
    const params = new URL(url, location.origin).searchParams;
    if (params.get("demoId") === "synthetic-large") {
      const offset = Number((params.get("cursor") ?? "test-0").split("-")[1]);
      const limit = Number(params.get("limit") ?? 100);
      const lines = Array.from(
        { length: Math.min(limit, 500 - offset) },
        (_, i) => {
          const n = offset + i;
          return {
            ...page.lines[0],
            clip_id: "large-" + n,
            source_ordinal: n,
            words: Array.from({ length: 100 }, (_, word_index) => ({
              ...page.lines[0].words[0],
              word_index,
              text: "word-" + (n * 100 + word_index),
            })),
          };
        },
      );
      return Response.json({
        ...page,
        next: offset + limit < 500 ? "test-" + (offset + limit) : null,
        previous: offset ? "test-" + Math.max(0, offset - limit) : null,
        lines,
      });
    }
    return Response.json({
      ...page,
      entries: [
        {
          type: "event",
          event: {
            event_id: "spawn",
            demo_id: "synthetic-demo",
            demo_time_ms: 64000,
            recorded_at: page.lines[0].recorded_at,
            map: "cp_synthetic",
            kind: "player_spawn",
            actor_handle: "Synthetic speaker 1",
            team: "red",
            player_class: "spy",
            callout: "Yard",
            callout_basis: "synthetic_source",
            environment_value: "EXT",
            environment_basis: "actor_bsp_geometry",
            environment_confidence: 0.8,
          },
        },
        { type: "voice", line: page.lines[0], role: "cue" },
        {
          type: "event",
          event: {
            event_id: "class",
            demo_id: "synthetic-demo",
            demo_time_ms: 67000,
            map: "cp_synthetic",
            kind: "player_changeclass",
            actor_handle: "Synthetic speaker 1",
            team: "red",
            player_class: "medic",
          },
        },
        { type: "voice", line: page.lines[1], role: "own" },
        {
          type: "event",
          event: {
            event_id: "charge",
            demo_id: "synthetic-demo",
            demo_time_ms: 73000,
            map: "cp_synthetic",
            kind: "player_chargedeployed",
            actor_handle: "Synthetic speaker 2",
          },
        },
        {
          type: "event",
          event: {
            event_id: "headshot",
            demo_id: "synthetic-demo",
            demo_time_ms: 73500,
            map: "cp_synthetic",
            kind: "player_death",
            actor_handle: "Synthetic speaker 2",
            target_handle: "Synthetic speaker 1",
            headshot: true,
          },
        },
        {
          type: "event",
          event: {
            event_id: "rocket",
            demo_id: "synthetic-demo",
            demo_time_ms: 73700,
            map: "cp_synthetic",
            kind: "rocket_jump",
            actor_handle: "Synthetic speaker 2",
          },
        },
        {
          type: "event",
          event: {
            event_id: "building",
            demo_id: "synthetic-demo",
            demo_time_ms: 73900,
            map: "cp_synthetic",
            kind: "object_destroyed",
            actor_handle: "Synthetic speaker 2",
            target_handle: "Synthetic speaker 1",
            target_status: "present",
            object_type: "sentrygun",
          },
        },
        {
          type: "event",
          event: {
            event_id: "unknown",
            demo_id: "synthetic-demo",
            demo_time_ms: 74000,
            map: "cp_synthetic",
            kind: "unsupported_event",
            actor_handle: "Synthetic speaker 2",
          },
        },
      ],
    });
  }
  return originalFetch(input, options);
};
const initial = {
  demoId: new URLSearchParams(location.search).has("large")
    ? "synthetic-large"
    : "synthetic-demo",
};
const filters = ref(initial);
window.addEventListener("hashchange", () => {
  filters.value = location.hash.includes("?")
    ? (Object.fromEntries(
        new URLSearchParams(location.hash.split("?")[1]),
      ) as typeof initial)
    : initial;
});
createApp({
  render: () =>
    h("main", [
      h(CartToaster),
      new URLSearchParams(location.search).has("mememelder")
        ? h(Mememelder, { snapshot: "1" })
        : new URLSearchParams(location.search).has("profile")
        ? h(SpeakerProfile, { speakerId: "76561198000000002" })
        : h(TranscriptReader, {
            filters: filters.value,
            onNavigate: (next: unknown) => {
              location.hash =
                "transcript?" +
                new URLSearchParams(next as Record<string, string>);
            },
          }),
    ]),
}).mount("#app");
