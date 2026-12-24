/** Synthetic acceptance surface; no archive media or real identities. */
import { createApp, h } from "vue";
import TranscriptReader from "./src/TranscriptReader.vue";
import type { ScreenplayEntry } from "./src/screenplay-state";
import "./src/style.css";
const entries: ScreenplayEntry[] = Array.from({ length: 205 }, (_, index) => ({ type: "voice", role: index === 0 ? "cue" : "own", line: {
  clip_id: `synthetic-${index}`, demo_id: index < 100 ? "synthetic-first" : "synthetic-last", map: index < 100 ? "cp_first" : "pl_last",
  speaker_name: `Performer ${index}`, steam_id: "synthetic-actor", transcript: `Line${index} café Привет Ω — ${index === 204 ? "Last line. " + "Long dialogue. ".repeat(500) + "中文 😀 <script>alert(1)</script>" : "Synthetic dialogue."}`,
  recorded_at: index < 100 ? "2026-11-16T00:07:19Z" : "2026-11-17T18:00:00Z", round_time_ms: null, source_ordinal: index, audio_url: "", words: [],
} }));
entries.splice(2, 0, { type: "chat", chat: { chat_id: "synthetic-chat", demo_id: "synthetic-first",
  source_ordinal: 2, demo_tick: 2, demo_time_ms: 25, round_number: 1, round_time_ms: 5,
  steam_id: "76561198000000001", handle: " =1+1", channel: "team", is_dead: true, text: 'First, "quoted"\nsecond line' } });
entries.splice(1, 0, { type: "event", event: { kind: "teamplay_round_start", event_id: "synthetic-round", demo_id: "synthetic-first", map: "cp_first", demo_time_ms: 0 } });
const nativeFetch = window.fetch;
const params = new URLSearchParams(location.search);
const testState = window as unknown as { pdfRequests: string[] };
testState.pdfRequests = [];
let firstPages = 0;
window.fetch = async (input, init) => {
  const url = new URL(String(input), location.origin);
  if (url.pathname !== "/api/screenplay") return nativeFetch(input, init);
  testState.pdfRequests.push(url.href);
  const cursor = url.searchParams.get("cursor");
  if (url.searchParams.has("token") && !cursor && ++firstPages === 2 && params.has("finalwithdrawn"))
    return Response.json({ error: "withdrawn private identity" }, { status: 410 });
  if (cursor && params.has("slow")) await new Promise(resolve => setTimeout(resolve, 2000));
  if (cursor && params.has("withdrawn")) return Response.json({ error: "withdrawn private identity" }, { status: 410 });
  const showEvents = url.searchParams.get("showEvents") !== "0";
  const visible = entries.filter(entry => showEvents || entry.type !== "event");
  const start = url.searchParams.has("clipId") ? 200 : Number(cursor || 0);
  const batch = visible.slice(start, start + 100);
  return Response.json({ token: showEvents ? "synthetic-events-token" : "synthetic-hidden-token", snapshot: "42", expires: "2099-01-01",
    scope: { demoId: "synthetic", steamId: "synthetic-actor", sides: true }, entries: batch, lines: [],
    next: start + 100 < visible.length ? String(start + 100) : null, previous: start ? String(Math.max(0, start - 100)) : null });
};
createApp({ render: () => h(TranscriptReader, {
  filters: { demoId: "synthetic", steamId: "synthetic-actor", clipId: "synthetic-204" }, actorSides: params.has("sides"),
  title: "Synthetic screenplay", apiBase: "",
}) }).mount("#app");
