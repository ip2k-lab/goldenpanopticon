import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { streamScreenplayLayout, type ScreenplayLayoutPage, createScreenplayLayout, screenplayLayoutPdf, mapWrappedWords, finalizedScreenplayPages, screenplayEntryPages } from "./src/screenplay-pdf.ts";
import type { ScreenplayEntry } from "./src/screenplay-state.ts";

const font = readFileSync(new URL("./src/assets/fonts/NotoSansMono-Regular.ttf", import.meta.url));
const signal = new AbortController().signal;
const text = "A".repeat(6000);
const entries: ScreenplayEntry[] = [{ type: "voice", line: {
  clip_id: "synthetic", demo_id: "synthetic", speaker_name: "Synthetic actor", steam_id: null,
  transcript: text, recorded_at: null, round_time_ms: null, source_ordinal: 0, audio_url: "",
  words: [{ word_index: 37, text, start_sample: 0, end_sample: 100, sample_rate: 100,
    playable: true, boundary_status: "exact", start_seconds: 0 }]
}}];
const options = { publicOrigin: "https://papers.example.invalid", title: "Synthetic", showEvents: true, credits: { title: "SYNTHETIC FILM", cast: [
  { steam_id: "76561198000000000", name: "Synthetic actor", classes: ["Scout"] }
] } };
const layoutCancellation = new AbortController();
const pendingLayout = createScreenplayLayout(Array.from({length: 100}, () => entries[0]), font, options, layoutCancellation.signal);
setTimeout(() => layoutCancellation.abort(), 0);
await assert.rejects(pendingLayout, { name: 'AbortError' });
// A full server's ordinary mixed roles fit one cast-list page with their
// portraits, complete identities and class lists, using the shared plan.
const denseCast = Array.from({ length: 48 }, (_, i) => ({
  steam_id: String(76561198000000000n + BigInt(i)), name: `Actor${i}`, classes: ['Scout', 'Medic'], has_voice: i < 24,
}));
const denseAvatar = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAqADAAQAAAABAAAAAgAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAgACAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A9Eooor+Sz+tD/9k=';
const denseOptions = { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true, credits: { title: 'Synthetic', cast: denseCast,
  avatars: Object.fromEntries(denseCast.map(member => [member.steam_id, denseAvatar])) } };
const dense = await createScreenplayLayout([], font, denseOptions, signal, true);
// Optional late portraits cannot move text, links, dialogue or page boundaries.
for (const cast of [denseCast.slice(0, 1), denseCast]) {
  const bare = await createScreenplayLayout(entries, font, { ...denseOptions, credits: { title: 'Synthetic', cast } }, signal);
  const illustrated = await createScreenplayLayout(entries, font, { ...denseOptions, credits: { title: 'Synthetic', cast, avatars: denseOptions.credits.avatars } }, signal);
  assert.deepEqual(illustrated.pages.map(page => ({ ...page, elements: page.elements.filter(e => e.kind !== 'image') })), bare.pages);
}
const castSheet = dense.pages[1];
assert.equal(dense.pages.filter(page => page.elements.some(e => e.kind === 'text' && e.text === 'CAST LIST')).length, 1);
assert.equal(castSheet.elements.filter(e => e.kind === 'image').length, 48);
assert.equal(castSheet.elements.filter(e => e.kind === 'link').length, 48);
for (const member of denseCast) assert.ok(castSheet.elements.some(e => e.kind === 'text' && e.text.includes(`${member.name} as Scout, Medic (${member.steam_id})`)));
assert.ok(castSheet.elements.some(e => e.kind === 'text' && e.text === 'NON-SPEAKING ROLES'));
assert.ok(castSheet.elements.every(e => e.y >= 72 && e.y <= 720));
const longCast = denseCast.map((member, i) => ({ ...member, name: i === 23 ? 'Long name '.repeat(70) : member.name }));
const longLayout = await createScreenplayLayout([], font, { ...denseOptions, credits: { ...denseOptions.credits, cast: longCast } }, signal);
assert.ok(longLayout.pages.filter(page => page.elements.some(e => e.kind === 'text' && e.text === 'CAST LIST')).length > 1);
for (const sheet of longLayout.pages) {
  const heading = sheet.elements.findIndex(e => e.kind === 'text' && e.text === 'NON-SPEAKING ROLES');
  if (heading >= 0) assert.ok(sheet.elements.slice(heading + 1).some(e => e.kind === 'link'), 'group heading stays with a role');
}

const layout = await createScreenplayLayout(entries, font, options, signal, true);
assert.ok(layout.pdf);
const noPdf = await createScreenplayLayout(entries, font, options, signal);
assert.equal(noPdf.pdf, undefined);
assert.deepEqual(noPdf.pages, layout.pages);
assert.equal(finalizedScreenplayPages(noPdf, false).length, noPdf.pages.length - 1);
assert.deepEqual(finalizedScreenplayPages(noPdf, true), noPdf.pages);
assert.ok(layout.pages.length > 4);
assert.ok(layout.pages[0].elements.some(item => item.kind === "text" && item.text === "SYNTHETIC FILM"));
assert.ok(layout.pages[1].elements.some(item => item.kind === "link"));
const fragments = layout.pages.flatMap(page => page.elements.filter(item => item.kind === "text" && item.part === "body").map(item => ({ page: page.number, ...item })));
assert.ok(new Set(fragments.map(item => item.page)).size > 1, "one word is actually split across pages");
assert.deepEqual(screenplayEntryPages(layout, 0), [...new Set(fragments.map(item => item.page))]);
assert.deepEqual(screenplayEntryPages(layout, 99), []);
assert.equal(fragments.map(item => item.text).join(""), text);
for (const fragment of fragments) {
  assert.equal(fragment.entryIndex, 0);
  assert.deepEqual(fragment.words, [{ wordIndex: 37, start: 0, end: fragment.text.length }]);
}
const mapped = mapWrappedWords("cafe\u0301 😀 LONGWORD", [
  { word_index: 1, text: "cafe\u0301" }, { word_index: 2, text: "😀" }, { word_index: 3, text: "LONGWORD" }
], ["café [U+1F600] LONG", "WORD"], value => value.normalize("NFC").replace("😀", "[U+1F600]"));
assert.deepEqual(mapped, [[{ wordIndex: 1, start: 0, end: 4 }, { wordIndex: 2, start: 5, end: 14 },
  { wordIndex: 3, start: 15, end: 19 }], [{ wordIndex: 3, start: 0, end: 4 }]]);
assert.deepEqual(mapWrappedWords("this hi", [{ word_index: 4, text: "hi" }], ["this hi"], value => value),
  [[{ wordIndex: 4, start: 5, end: 7 }]]);
const partial = await createScreenplayLayout(entries, font, options, signal);
const extended = await createScreenplayLayout([...entries, ...entries], font, options, signal);
assert.deepEqual(finalizedScreenplayPages(partial, false), extended.pages.slice(0, partial.pages.length - 1));
// Editorial groups represent every source event and never cross a barrier.
const actor = '76561198000000001', victim = '76561198000000002';
let hitId = 0;
const hit = (time: number | null, overrides: Record<string, unknown> = {}): ScreenplayEntry => ({
  type: 'event', event: { event_id: `hit-${hitId++}`, demo_id: 'demo', kind: 'player_hurt',
    demo_tick: time ?? undefined, demo_time_ms: time, round_number: 1, participants: [
      { role: 'attacker', steam_id: actor, handle: 'Actor' },
      { role: 'victim', steam_id: victim, handle: 'Victim' },
    ], ...overrides }
});
const burstEntries = [hit(0), hit(0), hit(0), hit(2000), hit(2000)];
const burstLayout = await createScreenplayLayout(burstEntries, font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true }, signal, true);
const burstBody = burstLayout.pages.flatMap(page => page.elements.filter(item => item.kind === 'text' && item.part === 'body'));
assert.deepEqual(burstBody.map(item => item.text), ['Actor hurts Victim (3 damage events).', 'Actor hurts Victim (2 damage events).']);
assert.deepEqual(burstBody[0].entryIndices, [0, 1, 2]);
assert.deepEqual(screenplayEntryPages(burstLayout, 2), screenplayEntryPages(burstLayout, 0));
assert.deepEqual(burstEntries.map(item => item.type === 'event' && item.event.demo_time_ms), [0, 0, 0, 2000, 2000]);
const sidesBurst = await createScreenplayLayout(burstEntries, font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true, actorSides: true }, signal);
assert.deepEqual(sidesBurst.pages.flatMap(page => page.elements.filter(item => item.kind === 'text' && item.part === 'body').map(item => item.text)),
  ['Actor hurts Victim (3 damage events).', 'Actor hurts Victim (2 damage events).']);
const spanning = [...Array.from({length:100}, (_, i) => hit(i + 10000)), hit(90000), hit(90000)];
const spanningPrefix = await createScreenplayLayout(spanning.slice(0, -1), font, { publicOrigin: "https://papers.example.invalid",title:'',showEvents:true}, signal);
const spanningComplete = await createScreenplayLayout(spanning, font, { publicOrigin: "https://papers.example.invalid",title:'',showEvents:true}, signal);
assert.deepEqual(finalizedScreenplayPages(spanningPrefix, false), spanningComplete.pages.slice(0, spanningPrefix.pages.length - 1));
assert.ok(spanningComplete.pages.flatMap(page => page.elements).some(item => item.kind === 'text' && item.entryIndices?.join(',') === '100,101'));

const barriers: ScreenplayEntry[] = [
  hit(0), hit(120, { demo_id: 'other' }), hit(240, { round_number: 2 }), hit(null),
  hit(360, { round_number: null }), hit(480, { participants: [
    { role: 'attacker', steam_id: null, handle: 'Actor' }, { role: 'victim', steam_id: victim, handle: 'Victim' }] }),
  hit(600, { kind: 'player_healed' }), entries[0], hit(720),
];
const barrierLayout = await createScreenplayLayout(barriers, font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true }, signal);
assert.ok(!barrierLayout.pages.flatMap(page => page.elements).some(item => item.kind === 'text' && /times\)/.test(item.text)));

// Full signed demo timelines may group unnumbered events after a recorded start,
// but never before it, after a win, or across a marker.
const marker = (kind: string, time: number): ScreenplayEntry => ({type: 'event', event: {
  event_id: `${kind}-${time}`, demo_id: 'demo', kind, demo_time_ms: time, round_number: null
}});
const unnumbered = (time: number | null) => hit(time, {round_number: null,kind:'player_healed',participants:[{role:'patient',steam_id:victim,handle:'Victim'},{role:'healer',steam_id:actor,handle:'Actor'}]});
const timeline = [unnumbered(0), unnumbered(120), marker('teamplay_round_start', 200),
  unnumbered(320), unnumbered(440), marker('teamplay_round_win', 500), unnumbered(620), unnumbered(740)];
const timelineOptions = { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true, fullDemoTimeline: true };
const timelineLayout = await createScreenplayLayout(timeline, font, timelineOptions, signal);
const timelineBodies = timelineLayout.pages.flatMap(page => page.elements.filter(item => item.kind === 'text' && item.part === 'body').map(item => item.text));
assert.equal(timelineBodies.filter(value => value.includes('(2 times)')).length, 1);
const filteredLayout = await createScreenplayLayout(timeline, font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true }, signal);
assert.ok(!filteredLayout.pages.flatMap(page => page.elements).some(item => item.kind === 'text' && item.text.includes('(2 times)')));
const reversed = [marker('teamplay_round_start', 200), unnumbered(400), unnumbered(300), unnumbered(420)];
const reversedLayout = await createScreenplayLayout(reversed, font, timelineOptions, signal);
assert.ok(!reversedLayout.pages.flatMap(page => page.elements).some(item => item.kind === 'text' && item.text.includes('(2 times)')));
const missingClock = [marker('teamplay_round_start', 200), unnumbered(null), unnumbered(320), unnumbered(440)];
const missingLayout = await createScreenplayLayout(missingClock, font, timelineOptions, signal);
assert.ok(!missingLayout.pages.flatMap(page => page.elements).some(item => item.kind === 'text' && item.text.includes('(2 times)')));
const prefixLayout = await createScreenplayLayout(timeline.slice(0, 5), font, timelineOptions, signal);
assert.deepEqual(finalizedScreenplayPages(prefixLayout, false), timelineLayout.pages.slice(0, prefixLayout.pages.length - 1));
const sourceVoice = entries[0];
if (sourceVoice.type !== 'voice') throw new Error('Expected synthetic voice');
const blankEntries: ScreenplayEntry[] = ['', ' \t\n'].map(transcript => ({
  type: 'voice', line: { ...sourceVoice.line, transcript },
}));
const blankLayout = await createScreenplayLayout(blankEntries, font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true, actorSides: true }, signal, true);
const blankBodies = blankLayout.pages.flatMap(page => page.elements.filter(item => item.kind === 'text' && item.part === 'body'));
assert.deepEqual(blankBodies.map(item => item.text), ['(untranscribed)', '(untranscribed)']);
assert.ok(blankBodies.every(item => item.words.length === 0), 'editorial text never maps to word timing');
assert.deepEqual(blankEntries.map(entry => entry.type === 'voice' && entry.line.transcript), ['', ' \t\n']);
// Source batches may split scenes, the maximum-size identically timed burst,
// or the entries adjacent to a multi-page speech. Compare every positioned
// element, word ID, source ordinal, and physical page against one-shot input.
const mixed = [...timeline, ...Array.from({length: 243}, (_, i) => hit(2000 + i)),
  ...Array.from({length: 103}, () => hit(5000)), entries[0], ...timeline, ...blankEntries];
const mixedOptions = { ...options, fullDemoTimeline: true };
const expected = await createScreenplayLayout(mixed, font, mixedOptions, signal, true);
async function* batchesOf(source: ScreenplayEntry[], width: number) {
  for (let i = 0; i < source.length; i += width) {
    yield [];
    yield source.slice(i, i + width);
  }
}
for (const width of [1, 97, 250]) {
  const received: ScreenplayLayoutPage[] = [];
  const count = await streamScreenplayLayout(batchesOf(mixed, width), font, mixedOptions, signal, async page => {
    await Promise.resolve();
    assert.equal(page.number, received.length + 1);
    received.push(page);
  });
  assert.equal(count, expected.pages.length);
  assert.deepEqual(received, expected.pages);
}
const stop = new AbortController();
let yielded = 0;
async function* ongoing() {
  while (true) {
    yielded++;
    yield spanning;
  }
}
await assert.rejects(streamScreenplayLayout(ongoing(), font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true },
  stop.signal, () => { stop.abort(); }), {name:'AbortError'});
assert.ok(yielded <= 2, 'the first completed sheet can cancel an unbounded source');
const manyLines: ScreenplayEntry = { type: 'voice', line: {...sourceVoice.line, words: [],
  transcript: Array(55).fill('a line').join('\n')} };
async function* longPaper() {
  for (let i = 0; i < 22; i++) yield Array<ScreenplayEntry>(100).fill(manyLines);
}
let lastPage = 0;
assert.equal(await streamScreenplayLayout(longPaper(), font, { publicOrigin: "https://papers.example.invalid",title:'Actor sides', actorSides:true, showEvents:true},
  signal, page => { assert.equal(page.number, ++lastPage); }), lastPage);
assert.ok(lastPage > 2000, 'a streamed actor book emits the complete tail beyond the browser PDF collection limit');
const temp = mkdtempSync(join(tmpdir(), "tf2-layout-"));
try {
  const path = join(temp, "synthetic.pdf");
  writeFileSync(path, Buffer.from(await layout.pdf.arrayBuffer()));
  const actual = execFileSync("pdftotext", ["-layout", path, "-"], { encoding: "utf8" }).split("\f");
  const replayPath = join(temp, "replayed.pdf");
  writeFileSync(replayPath, Buffer.from(await (await screenplayLayoutPdf(noPdf, font, false, signal)).arrayBuffer()));
  assert.deepEqual(execFileSync("pdftotext", ["-layout", replayPath, "-"], { encoding: "utf8" }).split("\f"), actual,
    "drawing the visible page plan preserves every page's text and placement");
  const replayDense = Buffer.from(await (await screenplayLayoutPdf(dense, font, false, signal)).arrayBuffer()).toString('latin1');
  assert.ok(replayDense.includes('/Subtype /Image'), 'replayed cast portraits remain embedded');
  assert.ok(replayDense.includes('papers.example.invalid/#speaker/'), 'replayed cast profile links remain present');
  const cancelled = new AbortController();
  const pendingReplay = screenplayLayoutPdf({ pages: Array.from({length: 100}, (_, i) => ({ ...noPdf.pages[0], number: i + 1 })) }, font, false, cancelled.signal);
  setTimeout(() => cancelled.abort(), 0);
  await assert.rejects(pendingReplay, { name: 'AbortError' });
  const burstPath = join(temp, "bursts.pdf");
  writeFileSync(burstPath, Buffer.from(await burstLayout.pdf!.arrayBuffer()));
  const actualBursts = execFileSync("pdftotext", ["-layout", burstPath, "-"], { encoding: "utf8" });
  const blankPath = join(temp, 'blank.pdf');
  writeFileSync(blankPath, Buffer.from(await blankLayout.pdf!.arrayBuffer()));
  const actualBlank = execFileSync('pdftotext', ['-layout', blankPath, '-'], { encoding: 'utf8' });
  assert.equal((actualBlank.match(/\(untranscribed\)/g) ?? []).length, 2);
  for (const item of burstBody) assert.ok(actualBursts.includes(item.text), "PDF retains each counted action");
  for (const page of layout.pages) {
    const predicted = page.elements.filter(item => item.kind === "text" && item.part === "body").map(item => item.text).join("");
    assert.equal((actual[page.number - 1].match(/A{10,}/g) || []).join("").length, predicted.length,
      `actual rendered PDF page ${page.number} has the planned body characters`);
  }
} finally { rmSync(temp, { recursive: true, force: true }); }
console.log("Shared PDF page plan matches rendered synthetic pages and split-word navigation.");

