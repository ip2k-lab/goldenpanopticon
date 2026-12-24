import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { collectScreenplay, readExportPage, isSingleDemoScreenplay, fetchCastAvatars } from "./src/screenplay-export.ts";
import { screenplayTitle, type ScreenplayCredits } from "./src/screenplay-credits.ts";
import { createScreenplayPdf } from "./src/screenplay-pdf.ts";
import type { ScreenplayEntry, ScreenplayPage } from "./src/screenplay-state.ts";
import type { TranscriptLine } from "./src/transcript-state.ts";

const signal = new AbortController().signal;
const source = { token: "synthetic-historical-token", snapshot: "42", showEvents: true };
const line = (index: number): TranscriptLine => ({ clip_id: `synthetic-${index}`, demo_id: index < 100 ? "demo-one" : "demo-two",
  map: index < 100 ? "cp_synthetic" : "pl_synthetic", speaker_name: `Performer ${index}`, steam_id: "synthetic-featured",
  transcript: `Line${index} café Привет Ω — punctuation.`, recorded_at: null, round_time_ms: null,
  source_ordinal: index, audio_url: "", words: [] });
export const fixture: ScreenplayEntry[] = Array.from({ length: 125 }, (_, index) => ({ type: "voice", role: index === 0 ? "cue" : "own", line: line(index) }));
fixture.splice(1, 0, { type: "event", event: { event_id: "event", demo_id: "demo-one", map: "cp_synthetic", kind: "teamplay_round_start", demo_time_ms: 0 } });
fixture.splice(2, 0, { type: "event", event: { event_id: "estimated-scene", demo_id: "demo-one", map: "cp_synthetic", kind: "rocket_jump", demo_time_ms: 1,
  actor_handle: "Map performer", environment_value: "EXT", environment_basis: "actor_bsp_geometry", environment_confidence: .4 } });
fixture.splice(3, 0, { type: "chat", chat: { chat_id: "chat", demo_id: "demo-one", map: "cp_synthetic", source_ordinal: 3, demo_tick: 3, demo_time_ms: 3,
  round_number: null, round_time_ms: null, steam_id: null, handle: "Chat actor", channel: "team", is_dead: true, text: "Typed text, not speech." } });
const killPhrases = [
  ['bat', null, 'Foo frags Bar with the Bat.'],
  ['tf_projectile_rocket', null, 'Foo frags Bar with the Rocket Launcher.'],
  ['awper_hand', 'headshot', 'Foo headshots Bar with the AWPer Hand.'],
  ['spy_cicle', 'backstab', 'Foo backstabs Bar with the Spy-Cicle.'],
  ['battleaxe', null, "Foo frags Bar with the Scotsman's Skullcutter."],
] as const;
for (const [weapon_log_classname,kill_detail] of killPhrases) fixture.splice(4,0,{type:'event',event:{
  event_id:'weapon-'+weapon_log_classname,demo_id:'demo-one',kind:'player_death',demo_time_ms:4,
  actor_handle:'Foo',target_handle:'Bar',death_flags_known:true,weapon_log_classname,kill_detail,
  weapon_icon:weapon_log_classname==='awper_hand'?'sniperrifle':weapon_log_classname,
}});
const worldPhrases = [
  ['eyeball_rocket','player_death','Bar dies from an eyeball rocket.'],
  ['spellbook_skeleton','player_death','Bar dies from a skeleton.'],
  ['crocodile','player_death','Bar dies from a crocodile.'],
  ['headtaker','player_death',"Bar dies from the Horseless Headless Horsemann's Headtaker."],
  ['crocodile','player_feign_death','Bar feigns death after damage from a crocodile.'],
  ['world','player_death','Bar dies.'],
] as const;
for (const [weapon_log_classname,kind] of worldPhrases) fixture.splice(4,0,{type:'event',event:{
  event_id:'world-'+weapon_log_classname+kind,demo_id:'demo-one',kind,demo_time_ms:4,
  actor_is_world:true,target_handle:'Bar',death_flags_known:true,weapon_log_classname,
  weapon_icon:weapon_log_classname,
}});
fixture.push({ type: "voice", line: { ...line(125), transcript: "Longword " + "Z".repeat(2000) + "\n" + "Long speech continues. ".repeat(600) + "ENDLONG 中文 😀 <script>alert(1)</script>" } });
const page = (entries: ScreenplayEntry[], next: string | null): ScreenplayPage => ({ token: source.token, snapshot: source.snapshot, expires: "2099-01-01",
  scope: { steamId: "synthetic-featured", sides: true }, previous: null, next, entries, lines: [] });
const document = (entries: ScreenplayEntry[]) => ({ token: source.token, snapshot: source.snapshot,
  showEvents: source.showEvents, expires: "2099-01-01", scope: { steamId: "synthetic-featured", sides: true }, total_entries: entries.length, entries });
let calls = 0;
const fetcher: typeof fetch = async (input, init) => {
  const url = new URL(String(input), "https://synthetic.invalid");
  calls++;
  assert.equal(url.pathname, "/api/screenplay/document");
  assert.equal(init?.cache, "no-store");
  assert.equal(url.searchParams.get("token"), source.token);
  assert.equal(url.searchParams.get("showEvents"), "1");
  return Response.json(document(fixture));
};
const result = await collectScreenplay(source, "", signal, () => {}, fetcher);
assert.equal(calls, 1);
assert.deepEqual(result, fixture, "complete original order, including cues/chat/events");
for (const status of [400, 403, 404, 410, 413, 429, 500]) {
  let count = 0;
  await assert.rejects(collectScreenplay(source, "", signal, () => {}, async () => {
    count++; return Response.json({ error: "private withdrawn identity" }, { status });
  }), error => error instanceof Error && !error.message.includes("private"));
  assert.equal(count, 1, "no fallback to another scope or paged collection");
}
await assert.rejects(readExportPage(source, "", signal, undefined, async () => Response.json({ ...page([], null), snapshot: "43" })));
for (const mismatch of [{snapshot:"43"}, {token:"wrong"}, {showEvents:false}, {total_entries:0}])
  await assert.rejects(collectScreenplay(source, "", signal, () => {}, async () => Response.json({...document(fixture), ...mismatch})));
const cancelled = new AbortController();
cancelled.abort();
await assert.rejects(collectScreenplay(source, "", cancelled.signal, () => {}, fetcher), { name: "AbortError" });
const largeDocument = await collectScreenplay(source, "", signal, () => {}, async () => Response.json(document([{ type: "voice", line: { ...line(0), transcript: "x".repeat(17 * 1024 * 1024) } }])));
assert.equal(largeDocument.length, 1);
await assert.rejects(collectScreenplay(source, "", signal, () => {}, async () => Response.json(document([{ type: "voice", line: { ...line(0), transcript: "x".repeat(33 * 1024 * 1024) } }]))));

assert.equal(isSingleDemoScreenplay({ demoId: "demo" }), true);
for (const scope of [null, {}, { demoId: "demo", day: "2026-01-01" }, { demoId: "demo", steamId: "1" }, { demoId: "demo", sides: true }])
  assert.equal(isSingleDemoScreenplay(scope), false);

await assert.rejects(fetchCastAvatars(["76561198000000000"], "", cancelled.signal), { name: "AbortError" });

const scratch = process.env.PDF_TEST_OUTPUT || mkdtempSync(join(tmpdir(), "tf2-pdf-test-"));
try {
  const font = readFileSync(new URL("./src/assets/fonts/NotoSansMono-Regular.ttf", import.meta.url));
  for (const showEvents of [true, false]) {
    const blob = await createScreenplayPdf(result, font, { publicOrigin: "https://papers.example.invalid", title: "Synthetic rehearsal", actorSides: true, featuredSteamId: "synthetic-featured", showEvents }, signal);
    assert.equal(blob.type, "application/pdf");
    const output = join(scratch, showEvents ? "sides.pdf" : "hidden.pdf");
    writeFileSync(output, Buffer.from(await blob.arrayBuffer()));
    // Poppler validates the actual file, rather than the layout implementation.
    const info = execFileSync("pdfinfo", [output], { encoding: "utf8" });
    assert.match(info, /612 x 792 pts \(letter\)/);
    assert.match(info, /JavaScript:\s+no/);
    assert.ok(Number(info.match(/Pages:\s+(\d+)/)?.[1]) > 5);
    const text = execFileSync("pdftotext", ["-layout", output, "-"], { encoding: "utf8" });
    assert.doesNotMatch(text, /Player events:|Text chat is marked separately/);
    assert.equal(text.includes("The round begins."), showEvents);
    const normalized = text.replace(/\s+/g, ' ');
    for (const [,,phrase] of [...killPhrases,...worldPhrases]) assert.equal(normalized.includes(phrase),showEvents,phrase);
    assert.equal(/^\s*EXT\. CP_SYNTHETIC\s*$/m.test(text), showEvents);
    assert.doesNotMatch(text, /\(ESTIMATED\)|actor map geometry|bsp-world-rays|confidence [0-9]/i);
    assert.doesNotMatch(text, /preceding cue|featured actor|\(cue\)/i);
    for (const expected of ["ACTOR SIDES", "team chat; dead", "Typed text, not speech.", "CP_SYNTHETIC", "PL_SYNTHETIC", "café", "Привет", "Ω", "ENDLONG", "[U+4E2D]", "[U+1F600]", "<script>alert(1)</script>", "(MORE)", "(CONT'D)"])
      assert.ok(text.includes(expected), expected);
    assert.equal((text.match(/Z/g) || []).length, 2000, "long unbroken word retains every character");
    for (let index = 0; index < 125; index++) assert.equal((text.match(new RegExp(`Line${index}\\b`, "g")) || []).length, 1);
    const pages = text.split("\f").filter(value => value.trim());
    for (const pageText of pages) {
      const lines = pageText.trim().split("\n");
      assert.ok(!/^\s*PERFORMER \d+(?: \(CONT'D\))?\s*$/.test(lines.at(-1)!), "no orphaned speaker");
      for (let index = 0; index < lines.length; index++) {
        if (!/^\s*PERFORMER \d+(?: \(CONT'D\))?\s*$/.test(lines[index])) continue;
        const following = lines.slice(index + 1).map(value => value.trim()).filter(value => value && value !== "(cue)");
        assert.ok(following.length && following[0] !== "(MORE)", "every speaker, including continuations, has dialogue on the same page");
      }
    }
    const bbox = execFileSync("pdftotext", ["-bbox", output, "-"], { encoding: "utf8" });
    for (const match of bbox.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)) {
      const [, xmin, ymin, xmax, ymax] = match;
      assert.ok(+xmin >= 107.9 && +xmax <= 540.1, `horizontal margins ${match[0]}`);
      assert.ok((+ymin >= 72 && +ymax <= 720) || (+ymin >= 20 && +ymax <= 50), `vertical margins ${match[0]}`);
    }
  }
  const cast = Array.from({ length: 120 }, (_, i) => ({ name: `Cast${i} café`, steam_id: String(76561198000000000n + BigInt(i)), classes: ["Scout", "Medic"], has_voice: i % 2 === 1 }));
  cast[2].name += " 中文 ".repeat(80);
  const originalZone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  const credits: ScreenplayCredits = { snapshot: "42", demo_id: "synthetic", recorded_at: "2026-01-02T00:05:00Z",
    map: "pl_borax_final", order_by: "first_gameplay_tick_then_steam_id", cast: cast.filter((_, i) => i !== 2).slice(0, 24) };
  const title = screenplayTitle(credits);
  if (originalZone === undefined) delete process.env.TZ; else process.env.TZ = originalZone;
  assert.equal(title, "pl_borax_final\n01 JAN 2026 16:05");
  const denseCast = Array.from({ length: 48 }, (_, i) => ({ name: `Actor${i}`, steam_id: String(76561198000000000n + BigInt(i)), classes: ['Scout', 'Medic'], has_voice: i < 24 }));
  const densePdf = await createScreenplayPdf([], font, { publicOrigin: "https://papers.example.invalid", title: '', showEvents: true, credits: { title: 'Synthetic', cast: denseCast } }, signal);
  const densePath = join(scratch, 'dense-cast.pdf');
  writeFileSync(densePath, Buffer.from(await densePdf.arrayBuffer()));
  const densePages = execFileSync('pdftotext', ['-layout', densePath, '-'], { encoding: 'utf8' }).split('\f');
  assert.match(densePages[1], /NON-SPEAKING ROLES/);
  for (const member of denseCast) assert.ok(densePages[1].includes(member.steam_id), `role ${member.name} stays on one cast page`);
  assert.doesNotMatch(densePages[2] || '', /CAST LIST/);
  const normalPdf = await createScreenplayPdf(fixture.slice(0, 2), font, { publicOrigin: "https://papers.example.invalid", title: "Synthetic", showEvents: true, credits: { ...credits, title } }, signal);
  const normalPath = join(scratch, "normal-cast.pdf");
  writeFileSync(normalPath, Buffer.from(await normalPdf.arrayBuffer()));
  const normalPages = execFileSync("pdftotext", ["-layout", normalPath, "-"], { encoding: "utf8" }).split("\f");
  for (const part of title.split("\n")) assert.ok(normalPages[0].includes(part), "PDF preserves map case and local time");
  assert.ok(!normalPages[0].includes("PL_BORAX_FINAL"));
  assert.match(normalPages[0], /STARRING:/);
  for (const member of credits.cast) assert.ok(normalPages[0].includes(member.name), "all normal cast names on cover");
  const coverBounds = execFileSync("pdftotext", ["-f", "1", "-l", "1", "-bbox", normalPath, "-"], { encoding: "utf8" });
  const wordY = (word: string) => {
    const match = [...coverBounds.matchAll(/<word xMin="[\d.]+" yMin="([\d.]+)" xMax="[\d.]+" yMax="([\d.]+)">([^<]*)<\/word>/g)]
      .find(entry => entry[3] === word);
    assert.ok(match, `missing cover word ${word}`);
    return { min: +match[1], max: +match[2] };
  };
  assert.ok(wordY("01").min - wordY("pl_borax_final").min >= 14.9, "date is physically below the map");
  assert.equal(wordY("01").min, wordY("16:05").min, "date and 24-hour time share a line");
  assert.ok(wordY("STARRING:").min - wordY("16:05").min >= 14.9, "cast follows the date");
  const firstName = coverBounds.match(/<word xMin="([\d.]+)" yMin="[\d.]+" xMax="[\d.]+" yMax="[\d.]+">Cast0<\/word>/);
  assert.ok(firstName && +firstName[1] > 250, "single-column starring stays centered on the page");
  assert.match(normalPages[1], /CAST LIST/);
  const [spoken, silent] = normalPages[1].split("NON-SPEAKING ROLES");
  assert.ok(silent, "cast includes a separate non-speaking group");
  for (const person of credits.cast) {
    assert.ok((person.has_voice ? spoken : silent).includes(person.steam_id));
    assert.ok(!(person.has_voice ? silent : spoken).includes(person.steam_id));
  }
  assert.doesNotMatch(normalPages[2], /^\s*(?:DEMO )?SCREENPLAY\s*$/m);
  assert.match(normalPages[2], /Line0\b/);
  for (const page of normalPages.slice(0, 3)) assert.ok(!/^\s*\d+\.\s*$/m.test(page), "front matter does not advance script numbering");
  const longMap = "pl_" + "longmap".repeat(25);
  const longTitle = `${longMap}\n01 JAN 2026 16:05`;
  const longPdf = await createScreenplayPdf([], font, { publicOrigin: "https://papers.example.invalid", title: "Synthetic", showEvents: false,
    credits: { ...credits, title: longTitle } }, signal);
  const longPath = join(scratch, "long-map.pdf");
  writeFileSync(longPath, Buffer.from(await longPdf.arrayBuffer()));
  const longCover = execFileSync("pdftotext", ["-f", "1", "-l", "1", "-bbox", longPath, "-"], { encoding: "utf8" });
  const words = [...longCover.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)];
  const dateIndex = words.findIndex(match => match[5] === "01");
  const dateWord = words[dateIndex];
  const mapWords = words.slice(0, dateIndex);
  assert.ok(mapWords.length > 1 && dateWord, "long map wraps before the date");
  assert.ok(mapWords.every(match => +match[1] >= 71.9 && +match[3] <= 540.1 && +match[2] < +dateWord[2]), "wrapped map remains within margins and above date");
  assert.equal(mapWords.map(match => match[5]).join(""), longMap, "wrapped map retains every character");
  const malformed = [{ steam_id: 'javascript:alert(1)', name: '<script>synthetic</script>', classes: [] }];
  const safePdf = await createScreenplayPdf([], font, { publicOrigin: "https://papers.example.invalid", title: "Synthetic", showEvents: false,
    credits: { title: "Synthetic", cast: malformed } }, signal);
  assert.ok(!Buffer.from(await safePdf.arrayBuffer()).includes(Buffer.from("/Subtype /Link")), "unvalidated identities never create profile links");
  const castPdf = await createScreenplayPdf(fixture.slice(0, 2), font, { publicOrigin: "https://papers.example.invalid", title: "Synthetic", showEvents: true, credits: { title: "Synthetic Film", cast } }, signal);
  const castPath = join(scratch, "cast.pdf");
  writeFileSync(castPath, Buffer.from(await castPdf.arrayBuffer()));
  const castText = execFileSync("pdftotext", ["-layout", castPath, "-"], { encoding: "utf8" }).split("\f");
  assert.match(castText[0], /Synthetic Film/);
  assert.match(castText[0], /STARRING:/);
  assert.match(castText[1], /CAST LIST/);
  for (const member of cast) assert.ok(castText.join("\n").includes(member.steam_id), member.steam_id);
  assert.ok(castText.filter(page => page.includes("CAST LIST")).length > 1);
  const links = execFileSync("pdftotext", ["-bbox", castPath, "-"], { encoding: "utf8" });
  assert.match(links, /CAST/);
  assert.ok(Buffer.from(await castPdf.arrayBuffer()).includes(Buffer.from("https://papers.example.invalid/#speaker/76561198000000000")));
  await assert.rejects(createScreenplayPdf(result, font, { publicOrigin: "https://papers.example.invalid", title: "Cancelled", showEvents: true }, cancelled.signal), { name: "AbortError" });
  console.log("PDF: bounded signed document, policy/expiry failures, cancellation, resource cap, Letter geometry, Unicode, long text and multi-page sides/events pass.");
} finally {
  if (!process.env.PDF_TEST_OUTPUT) rmSync(scratch, { recursive: true, force: true });
}
