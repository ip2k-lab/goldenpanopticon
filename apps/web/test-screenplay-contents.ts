import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createScreenplayLayout, streamScreenplayLayout, type ScreenplayContentsItem, type ScreenplayLayoutPage } from "./src/screenplay-pdf.ts";
import { sessionClock } from "./src/screenplay-credits.ts";
import { demoPaperClock } from "../api/src/demo-paper-clock.ts";
import type { ScreenplayEntry, GameplayEvent } from "./src/screenplay-state.ts";

const font = readFileSync(new URL("./src/assets/fonts/NotoSansMono-Regular.ttf", import.meta.url));
const signal = new AbortController().signal;
const origin = "https://papers.example.invalid";

// The browser formatter and the API's PDF/page substitution agree in every zone.
for (const instant of ["2026-01-02T00:05:00Z", "2026-07-15T23:59:00Z", "2025-12-31T23:30:00Z", null, "not a date"])
  for (const zone of ["UTC", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Chatham", "Australia/Lord_Howe"]) {
    const clock = sessionClock(instant, zone);
    assert.equal(clock, demoPaperClock({ map: "cp_x", recordedAt: instant }, zone).title, `${instant} ${zone}`);
    assert.ok(clock === "RECORDING TIME UNKNOWN" || /^\d\d [A-Z]{3} \d{4} \d\d:\d\d$/.test(clock));
  }
assert.equal(sessionClock("2026-01-02T00:05:00Z", "UTC"), "02 JAN 2026 00:05");
assert.equal(sessionClock("2026-01-02T00:05:00Z", "America/Los_Angeles"), "01 JAN 2026 16:05");
assert.throws(() => sessionClock("2026-01-02T00:05:00Z", "Not/AZone"), RangeError);

let ordinal = 0;
const voice = (demo: string, map: string | null, recordedAt: string | null, steamId: string, text = "Synthetic line."): ScreenplayEntry => ({
  type: "voice", role: steamId === "76561198000000001" ? "own" : "cue", line: {
    clip_id: `clip-${ordinal}`, demo_id: demo, speaker_name: steamId.endsWith("1") ? "Synthetic actor" : "Other actor",
    steam_id: steamId, transcript: text, recorded_at: recordedAt, round_time_ms: null, source_ordinal: ordinal++,
    audio_url: "", words: [], map,
  } });
const event = (demo: string, map: string, recordedAt: string | null, kind: string, extra: Partial<GameplayEvent> = {}): ScreenplayEntry => ({
  type: "event", event: { event_id: `event-${ordinal}`, demo_id: demo, source_ordinal: ordinal++, kind,
    demo_time_ms: ordinal * 1000, recorded_at: recordedAt, map, ...extra } });

const first = "2026-01-02T00:05:00Z", second = "2026-03-04T18:45:00Z";
const timeline: ScreenplayEntry[] = [
  event("demo-a", "cp_alpha", first, "teamplay_round_start", { round_number: 1 }),
  voice("demo-a", "cp_alpha", first, "76561198000000001"),
  event("demo-a", "cp_alpha", first, "teamplay_point_captured", { objective_name: "#Gravelpit_cap_A" }),
  event("demo-a", "cp_alpha", first, "teamplay_point_captured"),
  event("demo-a", "cp_alpha", first, "teamplay_round_win", { round_number: 1 }),
  event("demo-a", "cp_alpha", first, "player_death"),
  ...Array.from({ length: 120 }, () => voice("demo-b", "pl_beta", second, "76561198000000002", "Long ".repeat(30))),
  event("demo-b", "pl_beta", second, "teamplay_round_start"),
  voice("demo-c", null, null, "76561198000000001"),
];

// A full-demo screenplay lists maps (dated in readers, never on the page),
// rounds and captures, each with the sheet and first source ordinal.
const full = await createScreenplayLayout(timeline, font, { publicOrigin: origin, title: "", showEvents: true }, signal);
const stops = full.contents.map(({ kind, label, recordedAt }) => ({ kind, label, ...(kind === "map" && { recordedAt }) }));
assert.deepEqual(stops, [
  { kind: "map", label: "cp_alpha", recordedAt: first },
  { kind: "round", label: "Round 1 begins" },
  { kind: "capture", label: stops[2].label },
  { kind: "capture", label: "A control point is captured" },
  { kind: "round", label: "Round 1 ends" },
  { kind: "map", label: "pl_beta", recordedAt: second },
  { kind: "round", label: "Round begins" },
  { kind: "map", label: "MAP UNKNOWN", recordedAt: null },
]);
assert.match(stops[2].label, /is captured$/);
const pageOf = (pages: ScreenplayLayoutPage[], index: number) => pages.find(page => page.elements.some(e => e.kind === "text" &&
  (e.entryIndex === index || e.entryIndices?.includes(index))))!.number;
for (const item of full.contents) assert.equal(item.pageNumber, pageOf(full.pages, item.entryIndex), item.label);
assert.deepEqual(full.contents.map(item => item.entryIndex), [0, 0, 2, 3, 4, 6, 126, 127]);
assert.ok(full.contents.at(-1)!.pageNumber > 1, "the stream continues across sheets");
assert.ok(full.pages.every(page => page.elements.every(e => e.kind !== "text" || e.recordedAt === undefined)), "only sides headings are dated");
assert.ok(full.pages.some(page => page.elements.some(e => e.kind === "text" && e.part === "scene" && e.text === "CP_ALPHA")));

// Compact books hide every event, so only map stops remain.
const compact = await createScreenplayLayout(timeline, font, { publicOrigin: origin, title: "", showEvents: false }, signal);
assert.deepEqual(compact.contents.map(item => item.kind), ["map", "map", "map"]);

// Multi-demo actor sides: each session heading starts with its clock in the
// layout zone; a known instant marks only that first line for localization.
const sides = timeline.filter(entry => entry.type === "voice");
const sidesOptions = { publicOrigin: origin, title: "Actor sides", actorSides: true, featuredSteamId: "76561198000000001", showEvents: true };
for (const timeZone of [undefined, "America/Los_Angeles"]) {
  const book = await createScreenplayLayout(sides, font, { ...sidesOptions, timeZone }, signal);
  const zone = timeZone ?? "UTC";
  const headings = book.pages.flatMap(page => page.elements).filter(e => e.kind === "text" && e.part === "scene");
  assert.deepEqual(headings.map(e => e.kind === "text" && e.text), [
    `${sessionClock(first, zone)} CP_ALPHA`, `${sessionClock(second, zone)} PL_BETA`, "RECORDING TIME UNKNOWN MAP UNKNOWN"]);
  assert.deepEqual(headings.map(e => e.kind === "text" && e.recordedAt), [first, second, undefined]);
  assert.deepEqual(book.contents.map(({ kind, label, recordedAt, entryIndex }) => ({ kind, label, recordedAt, entryIndex })), [
    { kind: "map", label: "cp_alpha", recordedAt: first, entryIndex: 0 },
    { kind: "map", label: "pl_beta", recordedAt: second, entryIndex: 1 },
    { kind: "map", label: "MAP UNKNOWN", recordedAt: null, entryIndex: 121 },
  ]);
  for (const item of book.contents) assert.equal(item.pageNumber, pageOf(book.pages, item.entryIndex));
  if (!timeZone) {
    // Zones only substitute equal-width clocks: no other text or page moves.
    const local = await createScreenplayLayout(sides, font, { ...sidesOptions, timeZone: "Asia/Kolkata" }, signal);
    const strip = (pages: ScreenplayLayoutPage[]) => JSON.stringify(pages).replace(/\d\d [A-Z]{3} \d{4} \d\d:\d\d/g, "CLOCK");
    assert.equal(strip(local.pages), strip(book.pages));
  }
}
await assert.rejects(createScreenplayLayout(sides, font, { ...sidesOptions, timeZone: "Not/AZone" }, signal), RangeError);

// The streamed producer path collects the same stops as the in-memory layout.
const streamed: ScreenplayContentsItem[] = [];
await streamScreenplayLayout([timeline.slice(0, 50), timeline.slice(50)], font, { publicOrigin: origin, title: "", showEvents: true }, signal, () => {}, streamed);
assert.deepEqual(streamed, full.contents);
console.log("screenplay contents: ok");
