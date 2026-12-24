/** Private synthetic fixture; no recordings, audio or real identities. */
import { createApp, h, ref } from "vue";
import TranscriptReader from "./src/TranscriptReader.vue";
import type { TranscriptFilters, TranscriptLine } from "./src/transcript-state";
import type { ScreenplayEntry } from "./src/screenplay-state";
import "./src/style.css";
const line: TranscriptLine = {
  clip_id: "synthetic-voice", demo_id: "synthetic-demo", steam_id: "synthetic-sender",
  speaker_name: "Synthetic Speaker", transcript: "Spoken words", recorded_at: null,
  demo_time_ms: 1000, round_time_ms: 1000, source_ordinal: 1, audio_url: "/synthetic.wav",
  words: [{word_index: 0, text: "Spoken words", playable: false, start_sample: null,
    end_sample: null, sample_rate: 22050, boundary_status: "unavailable", start_seconds: null}],
};
const chat = (channel: string, id: string): ScreenplayEntry => ({ type: "chat", chat: {
  chat_id: id, demo_id: line.demo_id, source_ordinal: 2, demo_tick: 100,
  demo_time_ms: 2000, round_number: 1, round_time_ms: 2000, steam_id: "synthetic-sender",
  handle: "Actual synthetic handle", channel, is_dead: false, text: '<img src=x onerror="alert(1)"> typed & safe',
}});
const event: ScreenplayEntry = {type: "event", event: {event_id: "synthetic-event", demo_id: line.demo_id,
  demo_time_ms: 3000, kind: "rocket_jump", actor_handle: "Synthetic Speaker"}};
const state = { requests: [] as Record<string,string>[], delayNext: false, release: () => {} };
Object.assign(window, { chatTest: state });
window.fetch = async (input) => {
  const url = new URL(String(input), location.origin);
  if (!url.pathname.startsWith("/api/screenplay")) return new Response(null, {status:404});
  const query = Object.fromEntries(url.searchParams);
  state.requests.push(query);
  const on = query.showEvents === "1";
  const second = !!query.cursor;
  if (state.delayNext) {
    state.delayNext = false;
    // Deliberately ignore abort, like an already resolved fetch with delayed JSON.
    await new Promise<void>(resolve => { state.release = resolve; });
  }
  return Response.json({ token: "synthetic-token-" + query.showEvents, snapshot: "1", scope: {demoId:line.demo_id},
    expires: "2099-01-01", showEvents: on, events_available: true,
    lines: second ? [] : [line], previous: second ? "prev" : null, next: second ? null : "next",
    entries: second ? [chat("team", "second")] : [{type:"voice",line}, chat("global","first"), ...(on ? [event] : [])],
  });
};
const filters = ref<TranscriptFilters>(new URLSearchParams(location.search).has("tokenOnly")
  ? {token:"synthetic-token",cursor:"next"} : {demoId:line.demo_id});
createApp({render: () => h("main", [h(TranscriptReader, {filters: filters.value,
  actorSides: new URLSearchParams(location.search).has("sides"),
  onNavigate: (next: TranscriptFilters) => { filters.value = next; },
})])}).mount("#app");
