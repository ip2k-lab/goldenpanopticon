import { castSections, sessionClock, type CastMember } from "./screenplay-credits.ts";
import { requirePublicOrigin } from "./public-origin.ts";
import { jsPDF } from "jspdf";
import { maxScreenplayBurst, screenplayBurst } from "./screenplay-bursts.ts";
import { advanceScene, entryDemo, eventAction, chatMarker } from "./screenplay-state.ts";
import type { ScreenplayEntry, SceneContext } from "./screenplay-state.ts";

// Points: US Letter, 1.5" binding margin, 1" right/top/bottom;
// dialogue 2.5"..6", character 3.7", parenthetical 3.1".
export const paper = { width: 612, height: 792, left: 108, right: 540, top: 72, bottom: 720,
  dialogue: 180, dialogueRight: 432, character: 266.4, parenthetical: 223.2, leading: 12 };
export type PdfCredits = { title: string; cast: CastMember[]; avatars?: Record<string, string> };
export type ScreenplayPageText = { kind: "text"; text: string; x: number; y: number; fontSize: number;
  align: "left" | "center" | "right"; baseline: "top" | "alphabetic"; entryIndex: number | null;
  entryIndices?: number[];
  part: "front" | "heading" | "scene" | "speaker" | "cue" | "body" | "continuation" | "pageNumber";
  words: { wordIndex: number; start: number; end: number }[];
  /** Actor-sides map heading: the text starts with this instant's
   * fixed-width clock in the layout zone, localized in place by readers. */
  recordedAt?: string };
export type ScreenplayPageImage = { kind: "image"; data: string; x: number; y: number; width: number; height: number };
export type ScreenplayPageLink = { kind: "link"; url: string; x: number; y: number; width: number; height: number };
export type ScreenplayLayoutPage = { number: number; elements: (ScreenplayPageText | ScreenplayPageImage | ScreenplayPageLink)[] };
/** One table-of-contents stop. Maps start at a demo or map change; rounds and
 * captures are their visible event actions. `entryIndex` is the first source
 * index of the stop and `pageNumber` the sheet where it begins. */
export type ScreenplayContentsItem = { kind: "map" | "round" | "capture"; label: string;
  recordedAt?: string | null; pageNumber: number; entryIndex: number };
export type ScreenplayLayout = { pages: ScreenplayLayoutPage[]; contents: ScreenplayContentsItem[]; pdf?: Blob };
/** `timeZone` (default UTC) only dates actor-sides map headings. */
export type PdfOptions = { publicOrigin: string; title: string; actorSides?: boolean; featuredSteamId?: string; showEvents: boolean; fullDemoTimeline?: boolean; credits?: PdfCredits; timeZone?: string };
export const unknownMap = "MAP UNKNOWN";
const unrecordedLocation = "LOCATION UNRECORDED";

function entryRecordedAt(entry: ScreenplayEntry): string | null {
  const value = entry.type === "voice" ? entry.line.recorded_at : entry.type === "chat" ? entry.chat.recorded_at : entry.event.recorded_at;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function contentsStop(entry: ScreenplayEntry, action: string): Pick<ScreenplayContentsItem, "kind" | "label"> | undefined {
  if (entry.type !== "event") return undefined;
  const { kind, round_number: round } = entry.event;
  const numbered = typeof round === "number" && Number.isSafeInteger(round) && round > 0 ? ` ${round}` : "";
  if (kind === "teamplay_round_start") return { kind: "round", label: `Round${numbered} begins` };
  if (kind === "teamplay_round_win") return { kind: "round", label: `Round${numbered} ends` };
  if (kind === "teamplay_point_captured") return { kind: "capture", label: action.replace(/\.$/, "") };
  return undefined;
}

/** Finalized pages never change as complete entries are appended. */
export function finalizedScreenplayPages(layout: ScreenplayLayout, complete: boolean): ScreenplayLayoutPage[] {
  return complete ? layout.pages : layout.pages.slice(0, -1);
}

/** An entry can occupy multiple pages; hidden events have no rendered pages. */
export function screenplayEntryPages(layout: ScreenplayLayout, entryIndex: number): number[] {
  return layout.pages.filter(page => page.elements.some(item => item.kind === "text" &&
    (item.entryIndex === entryIndex || item.entryIndices?.includes(entryIndex)) && item.part === "body")).map(page => page.number);
}

/** Match rendered fragments to original word IDs without inventing timings.
 * A word split across physical pages appears as a fragment on each page.
 * An unmatchable token stays plain text rather than pointing at a wrong word. */
export function mapWrappedWords(original: string, words: { word_index: number; text: string }[],
  lines: string[], transform: (value: string) => string): ScreenplayPageText["words"][] {
  if (!words.length) return lines.map(() => []);
  let wordCursor = 0;
  const offsets = words.map(word => {
    if (!word.text) return null;
    let start = original.indexOf(word.text, wordCursor);
    // Do not map an ASR token to a substring inside an unrelated word.
    const wordChar = (value: string | undefined) => !!value && /[\p{L}\p{N}_]/u.test(value);
    while (start >= 0 && ((wordChar(word.text[0]) && wordChar(original[start - 1])) ||
      (wordChar(word.text.at(-1)) && wordChar(original[start + word.text.length])))) {
      start = original.indexOf(word.text, start + 1);
    }
    if (start < 0) return null;
    wordCursor = start + word.text.length;
    return { start, end: wordCursor, wordIndex: word.word_index };
  }).filter((word): word is NonNullable<typeof word> => word !== null);
  // Store one rendered interval per matched word, not an object per character.
  // That keeps very long unbroken dialogue bounded by the number of words.
  const renderedWords: { start: number; end: number; wordIndex: number }[] = [];
  let rendered = "", sourceWord = 0;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const segment of segmenter.segment(original)) {
    const value = transform(segment.segment), start = rendered.length;
    rendered += value;
    while (sourceWord < offsets.length && offsets[sourceWord].end <= segment.index) sourceWord++;
    const word = offsets[sourceWord];
    if (!word || word.start >= segment.index + segment.segment.length || word.end <= segment.index) continue;
    const last = renderedWords.at(-1);
    if (last?.wordIndex === word.wordIndex && last.end === start) last.end = rendered.length;
    else renderedWords.push({ start, end: rendered.length, wordIndex: word.wordIndex });
  }
  let cursor = 0, wordPosition = 0;
  return lines.map(line => {
    const start = rendered.indexOf(line, cursor);
    if (start < 0) return [];
    cursor = start + line.length;
    while (wordPosition < renderedWords.length && renderedWords[wordPosition].end <= start) wordPosition++;
    const pieces: ScreenplayPageText["words"] = [];
    for (let i = wordPosition; i < renderedWords.length && renderedWords[i].start < cursor; i++) {
      const word = renderedWords[i];
      pieces.push({ wordIndex: word.wordIndex, start: Math.max(word.start, start) - start,
        end: Math.min(word.end, cursor) - start });
    }
    return pieces;
  });
}

function screenplayPdfDocument(font: Uint8Array, actorSides?: boolean) {
  const doc = new jsPDF({ unit: "pt", format: "letter", putOnlyUsedFonts: true, compress: true });
  let binary = "";
  for (let i = 0; i < font.length; i += 8192) binary += String.fromCharCode(...font.subarray(i, i + 8192));
  doc.addFileToVFS("NotoSansMono.ttf", btoa(binary));
  doc.addFont("NotoSansMono.ttf", "Screenplay", "normal");
  doc.setFont("Screenplay");
  doc.setFontSize(12);
  doc.setLineHeightFactor(1);
  doc.setTextColor(0);
  doc.setProperties({ title: actorSides ? "Actor sides" : "Screenplay", creator: "The Golden Frying Panopticon" });
  return doc;
}

type EntryBatches = AsyncIterable<readonly ScreenplayEntry[]> | Iterable<readonly ScreenplayEntry[]>;
type PageSink = (page: ScreenplayLayoutPage) => Promise<void> | void;

// Leave enough future entries to decide a burst exactly as in a complete
// document. Chunks may be empty, or split a burst at any source ordinal.
async function* layoutWindows(batches: EntryBatches, signal: AbortSignal) {
  let tail: ScreenplayEntry[] = [], base = 0;
  for await (const batch of batches) {
    signal.throwIfAborted();
    for (let i = 0; i < batch.length; i += 250) {
      const entries = tail.concat(batch.slice(i, i + 250));
      const starts = Math.max(0, entries.length - (maxScreenplayBurst - 1));
      if (starts) yield { entries, starts, base };
      tail = entries.slice(starts);
      base += starts;
    }
  }
  if (tail.length) yield { entries: tail, starts: tail.length, base };
}

/** Emit one finalized physical sheet at a time. Source indices are zero-based
 * across the entire ordered input, including entries in earlier batches. */
export async function streamScreenplayLayout(batches: EntryBatches, font: Uint8Array,
  options: PdfOptions, signal: AbortSignal, onPage: PageSink, contents: ScreenplayContentsItem[] = []): Promise<number> {
  signal.throwIfAborted();
  return layoutPages(batches, screenplayPdfDocument(font, options.actorSides), options, signal, onPage, false, contents);
}

export async function createScreenplayLayout(entries: ScreenplayEntry[], font: Uint8Array,
  options: PdfOptions, signal: AbortSignal, includePdf = false): Promise<ScreenplayLayout> {
  signal.throwIfAborted();
  const doc = screenplayPdfDocument(font, options.actorSides);
  const pages: ScreenplayLayoutPage[] = [], contents: ScreenplayContentsItem[] = [];
  await layoutPages([entries], doc, options, signal, page => {
    if (page.number > 2000) throw new Error("This screenplay is too large for a browser download.");
    pages.push(page);
  }, includePdf, contents);
  return { pages, contents, ...(includePdf ? { pdf: doc.output("blob") } : {}) };
}

async function layoutPages(batches: EntryBatches, doc: jsPDF, options: PdfOptions,
  signal: AbortSignal, onPage: PageSink, drawPdf: boolean, contents: ScreenplayContentsItem[]): Promise<number> {
  const timeZone = options.timeZone ?? "UTC";
  sessionClock("1970-01-01T00:00:00Z", timeZone); // reject an invalid zone before any output
  const publicOrigin = requirePublicOrigin(options.publicOrigin);
  let page: ScreenplayLayoutPage = { number: 1, elements: [] };
  const advancePage = async () => {
    signal.throwIfAborted();
    await onPage(page);
    signal.throwIfAborted();
    page = { number: page.number + 1, elements: [] };
    if (drawPdf) doc.addPage("letter", "portrait");
  };
  let entryIndex: number | null = null;
  let entryIndices: number[] | undefined;
  let part: ScreenplayPageText["part"] = "front";
  let fragmentWords: ScreenplayPageText["words"] = [];
  let datedAt: string | undefined;
  const write = (value: string, x: number, y: number,
    opts: { align?: "left" | "center" | "right"; baseline?: "top" | "alphabetic" } = {}) => {
    page.elements.push({ kind: "text", text: value, x, y, fontSize: doc.getFontSize(),
      align: opts.align ?? "left", baseline: opts.baseline ?? "alphabetic", entryIndex, entryIndices, part, words: fragmentWords,
      ...(datedAt !== undefined && { recordedAt: datedAt }) });
    if (drawPdf) doc.text(value, x, y, opts);
  };
  // Glyph coverage is finite. Preserve unsupported characters as explicit Unicode
  // escapes instead of silently emitting blank boxes (including astral emoji).
  const metadata = doc.getFont().metadata as unknown as { characterToGlyph(code: number): number };
  let escaped = false;
  const text = (value: string) => Array.from(value.normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, "    "))
    .map(char => {
      const code = char.codePointAt(0)!;
      if (char === "\n" || (code >= 32 && code !== 127 && metadata.characterToGlyph(code))) return char;
      escaped = true;
      return `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
    }).join("");
  const wrap = (value: string, width: number): string[] => doc.splitTextToSize(text(value), width);
  let y = paper.top;
  let scriptPage = 1;
  const newPage = async () => {
    await advancePage();
    const previousPart = part, previousWords = fragmentWords;
    part = "pageNumber"; fragmentWords = [];
    write(`${++scriptPage}.`, paper.right, 36, { align: "right" });
    part = previousPart; fragmentWords = previousWords;
    y = paper.top;
  };
  // Noto's font bounding box extends five points beyond a 12pt line slot.
  const room = (lines: number) => { if (y + lines * paper.leading + 5 > paper.bottom) return newPage(); };
  const draw = async (line: string, x: number) => {
    if (y + paper.leading + 5 > paper.bottom) await newPage();
    write(line, x, y + 1, { baseline: "top" });
    y += paper.leading;
  };
  const paragraph = async (lines: string[], x: number) => { for (const line of lines) await draw(line, x); };
  const gap = () => { y += paper.leading; };
  if (options.credits && !options.actorSides) {
    const { credits } = options;
    // Physical cover: title in the upper third, centered on the sheet. The
    // cast names flow in columns so ordinary TF2 rosters stay on one page.
    doc.setFontSize(12);
    let coverY = 210;
    for (const line of credits.title.split("\n").flatMap(part => wrap(part, 468))) {
      write(line, paper.width / 2, coverY, { align: "center", baseline: "top" });
      coverY += 15;
    }
    coverY += 26;
    write("STARRING:", paper.width / 2, coverY, { align: "center", baseline: "top" });
    coverY += 22;
    // For exceptional casts, continue the names after the cast list instead of
    // shrinking them below a readable size or dropping them.
    const names = credits.cast.flatMap(member => wrap(member.name, 218));
    const perColumn = Math.max(0, Math.floor((700 - coverY) / 12));
    const onCover = Math.min(names.length, perColumn * 2);
    const columns = onCover > perColumn ? 2 : 1;
    const columnRows = Math.ceil(onCover / columns);
    for (let i = 0; i < onCover; i++)
      write(names[i], columns === 1 ? paper.width / 2 : i < columnRows ? 190 : 422,
        coverY + (i % columnRows) * 12, { align: "center", baseline: "top" });
    const header = () => {
      doc.setFontSize(12);
      write("CAST LIST", paper.width / 2, 72, { align: "center", baseline: "top" });
      return 100;
    };
    await advancePage();
    let castY = header();
    doc.setFontSize(10);
    // Preserve larger portraits for short casts; compact rows give ordinary
    // full-server rosters room without reducing the readable type size.
    const compactCast = credits.cast.length > 28;
    const rowHeight = compactCast ? 12 : 22;
    const headingHeight = compactCast ? 14 : 22;
    const avatarSize = compactCast ? 11 : 20;
    const textX = compactCast ? 124 : 134;
    const textWidth = compactCast ? 404 : 394;
    for (const { heading, members } of castSections(credits.cast)) {
      if (heading) {
        if (castY + headingHeight + rowHeight > 720) { await advancePage(); castY = header(); doc.setFontSize(10); }
        write(heading, 108, castY + (compactCast ? 0 : 3), { baseline: "top" });
        castY += headingHeight;
      }
      for (const member of members) {
        signal.throwIfAborted();
        const lines = wrap(`${member.name}${member.classes.length ? ` as ${member.classes.join(", ")}` : ""} (${member.steam_id})`, textWidth);
        if (castY + rowHeight > 720) { await advancePage(); castY = header(); doc.setFontSize(10); }
        const avatar = credits.avatars?.[member.steam_id];
        if (avatar) { try {
          if (drawPdf) doc.addImage(avatar, "JPEG", 108, castY, avatarSize, avatarSize);
          else doc.getImageProperties(avatar);
          page.elements.push({ kind: "image", data: avatar, x: 108, y: castY, width: avatarSize, height: avatarSize });
        } catch { /* optional thumbnail */ } }
        // Split even a single extraordinarily long name across pages.
        for (const line of lines) {
          if (castY + 12 > 720) { await advancePage(); castY = header(); doc.setFontSize(10); }
          write(line, textX, castY, { baseline: "top" });
          if (/^[0-9]{17}$/.test(member.steam_id)) {
            const width = Math.min(textWidth, doc.getTextWidth(line));
            const url = `${publicOrigin}/#speaker/${member.steam_id}`;
            if (drawPdf) doc.link(textX, castY, width, 12, { url });
            page.elements.push({ kind: "link", url, x: textX, y: castY, width, height: 12 });
          }
          castY += 12;
        }
        castY += Math.max(lines.length > 1 ? 2 : 0, rowHeight - lines.length * 12);
      }
    }
    if (onCover < names.length) {
      await advancePage();
      let extraY = header();
      write("STARRING (CONTINUED)", 108, extraY, { baseline: "top" });
      extraY += 20;
      for (const name of names.slice(onCover)) {
        if (extraY + 16 > 720) { await advancePage(); extraY = header(); }
        write(name, 108, extraY, { baseline: "top" });
        extraY += 13;
      }
    }
    await advancePage();
    doc.setFontSize(12);
    y = paper.top;
  }
  part = "heading";
  if (options.actorSides) {
    if (options.title && !/^actor sides\b/i.test(options.title)) {
      await paragraph(wrap(options.title.toUpperCase(), paper.right - paper.left), paper.left);
      gap();
    }
    const heading = /^actor sides\b/i.test(options.title) ? options.title.toUpperCase() : "ACTOR SIDES";
    await paragraph(wrap(heading, paper.right - paper.left), paper.left);
    gap();
  }

  let context: SceneContext | undefined, sceneKey = "", mapKey = "";
  let roundDemo = "", openRoundStart: number | undefined, lastClock: number | undefined, clockInvalid = false;
  let lastYield = performance.now();
  let nextIndex = 0;
  for await (const { entries, starts, base } of layoutWindows(batches, signal)) {
    for (let index = Math.max(0, nextIndex - base); index < starts; index++) {
      // Yield on elapsed work, rather than paying a timer clamp every fixed
      // number of inexpensive entries. Cancellation can then run between slices.
      if (performance.now() - lastYield >= 16) {
        await new Promise(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
        lastYield = performance.now();
      }
      const entry = entries[index];
      entryIndex = base + index;
      nextIndex = entryIndex + 1;
      if (options.fullDemoTimeline) {
        const demo = entryDemo(entry);
        if (roundDemo !== demo) { roundDemo = demo; openRoundStart = undefined; lastClock = undefined; clockInvalid = false; }
        const time = entry.type === "event" ? entry.event.demo_time_ms : entry.type === "chat" ? entry.chat.demo_time_ms : entry.line.demo_time_ms;
        if (typeof time !== "number" || !Number.isFinite(time) || (lastClock !== undefined && time < lastClock)) {
          openRoundStart = undefined; clockInvalid = true;
        } else lastClock = time;
        if (entry.type === "event" && (entry.event.kind === "teamplay_round_start" || entry.event.kind === "teamplay_round_win")) {
          const time = entry.event.demo_time_ms;
          openRoundStart = !clockInvalid && entry.event.kind === "teamplay_round_start" && typeof time === "number" && Number.isFinite(time)
            ? time : undefined;
        }
      }
      let action = entry.type === "event" && options.showEvents ? eventAction(entry.event) : null;
      if (entry.type === "event" && !action) continue;
      const stop = action ? contentsStop(entry, action) : undefined;
      context = advanceScene(entry, context);
      entryIndices = undefined;
      if (entry.type === "event" && action!.length <= 160) {
        const end = screenplayBurst(entries, index, context, options.fullDemoTimeline ? openRoundStart : undefined);
        if (end > index) {
          entryIndices = Array.from({ length: end - index + 1 }, (_, offset) => base + index + offset);
          action = entry.event.kind === 'player_hurt'
            ? `${action!.replace(/\.$/, "")} (${entryIndices.length} damage events).`
            : `${action!.replace(/\.$/, "")} (${entryIndices.length} times).`;
          const last = entries[end];
          if (options.fullDemoTimeline && last.type === "event") lastClock = last.event.demo_time_ms ?? undefined;
          index = end;
          nextIndex = base + end + 1;
        }
      }
      const key = entryDemo(entry) + "|" + context.label;
      // A map stop is a demo or map change; its scene label always changes too.
      const map = entryDemo(entry) + "|" + context.map;
      const mapChange = map !== mapKey, recordedAt = mapChange ? entryRecordedAt(entry) : null;
      mapKey = map;
      // Actor sides span sessions: their map headings carry the session clock.
      const dated = mapChange && !!options.actorSides;
      const sceneLabel = dated
        ? `${sessionClock(recordedAt, timeZone)} ${context.map === unrecordedLocation ? context.label.replace(unrecordedLocation, unknownMap) : context.label}`
        : context.label;
      const slug = key !== sceneKey ? wrap(sceneLabel, paper.right - paper.left) : [];
      sceneKey = key;
      let body: string[], speaker: string[] = [], cue: string[] = [];
      let bodyWords: ScreenplayPageText["words"][] = [];
      if (entry.type === "event") body = wrap(action!, paper.right - paper.left);
      else {
        const voice = entry.type === "voice";
        const name = voice ? entry.line.speaker_name : entry.chat.handle;
        const original = voice ? entry.line.transcript : entry.chat.text;
        const untranscribed = voice && !original.trim();
        body = wrap(untranscribed ? "(untranscribed)" : original, paper.dialogueRight - paper.dialogue);
        if (voice && !untranscribed) bodyWords = mapWrappedWords(original, entry.line.words, body, text);
        speaker = wrap(name.toUpperCase(), paper.right - paper.character);
        if (!voice) cue = wrap(`(${chatMarker(entry.chat)}${entry.chat.is_dead ? "; dead" : ""})`, paper.dialogueRight - paper.parenthetical);
      }
      // Keep a scene heading with the speaker/cue and at least two body lines.
      // Normal dialogue blocks stay whole; exceptionally long ones continue below.
      const prefix = slug.length + (slug.length ? 1 : 0);
      const minimum = prefix + speaker.length + cue.length + Math.min(3, body.length);
      const whole = prefix + speaker.length + cue.length + body.length;
      await room(whole <= 53 ? whole : Math.min(53, minimum));
      if (mapChange) contents.push({ kind: "map", label: context.map === unrecordedLocation ? unknownMap : context.map,
        recordedAt, pageNumber: page.number, entryIndex: entryIndex! });
      if (stop) contents.push({ ...stop, pageNumber: page.number, entryIndex: entryIndex! });
      part = "scene";
      if (slug.length) {
        // Only the first line holds the clock; a known instant is localizable.
        datedAt = dated && recordedAt ? recordedAt : undefined;
        await draw(slug[0], paper.left);
        datedAt = undefined;
        await paragraph(slug.slice(1), paper.left);
        gap();
      }
      part = "speaker"; await paragraph(speaker, paper.character);
      part = "cue"; await paragraph(cue, paper.parenthetical);
      part = "body";
      for (let line = 0; line < body.length; line++) {
        const remaining = body.length - line;
        if (speaker.length && y + Math.min(remaining, 3) * paper.leading + 5 > paper.bottom) {
          // Break before the last available line, retaining a continuation marker.
          part = "continuation";
          if (y + paper.leading + 5 <= paper.bottom) await draw("(MORE)", paper.parenthetical);
          await newPage();
          await paragraph([...speaker.slice(0, -1), ...wrap(speaker.at(-1)! + " (CONT'D)", paper.right - paper.character)], paper.character);
          await paragraph(cue, paper.parenthetical);
          part = "body";
        }
        fragmentWords = bodyWords[line] ?? [];
        await draw(body[line], speaker.length ? paper.dialogue : paper.left);
        fragmentWords = [];
      }
      gap();
    }
  }
  entryIndex = null; entryIndices = undefined; part = "heading";
  if (!nextIndex) await paragraph(wrap("No transmissions in this transcript.", paper.right - paper.left), paper.left);
  if (escaped) { gap(); await paragraph(wrap("Characters outside the embedded font are preserved as [U+XXXX] Unicode code points.", paper.right - paper.left), paper.left); }
  signal.throwIfAborted();
  await onPage(page);
  return page.number;
}

/** Draw the reader's already formatted pages without repeating text wrapping. */
export async function screenplayLayoutPdf(layout: ScreenplayLayout, font: Uint8Array,
  actorSides: boolean | undefined, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const doc = screenplayPdfDocument(font, actorSides);
  for (const [index, page] of layout.pages.entries()) {
    if (index % 20 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
    if (index) doc.addPage("letter", "portrait");
    for (const element of page.elements) {
      if (element.kind === "text") {
        doc.setFontSize(element.fontSize);
        doc.text(element.text, element.x, element.y, { align: element.align, baseline: element.baseline });
      } else if (element.kind === "image") {
        doc.addImage(element.data, "JPEG", element.x, element.y, element.width, element.height);
      } else doc.link(element.x, element.y, element.width, element.height, { url: element.url });
    }
  }
  signal.throwIfAborted();
  return doc.output("blob");
}

export async function createScreenplayPdf(entries: ScreenplayEntry[], font: Uint8Array,
  options: PdfOptions, signal: AbortSignal): Promise<Blob> {
  return (await createScreenplayLayout(entries, font, options, signal, true)).pdf!;
}
