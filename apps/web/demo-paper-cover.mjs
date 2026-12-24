import { open } from 'node:fs/promises';
import { demoPaperClock } from '../api/src/demo-paper-clock.ts';

const alphabet = '0123456789 :ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const marker = '%TF2-COVER-DATE';
const headingMarker = '%TF2-HEADING-DATE';
const prefixLimit = 4 * 1024 * 1024;
export const maxHeadingDates = 50000;

/** The normal producer receives the protected demo credits and formats the
 * portable cover in UTC. Viewer-local substitution uses the same one line. */
export function demoPaperOptions(credits, showEvents) {
  if (!credits || !Array.isArray(credits.cast) ||
      (credits.map !== null && typeof credits.map !== 'string') ||
      (credits.recorded_at !== null && !Number.isFinite(Date.parse(credits.recorded_at))))
    throw Error('Invalid prepared demo credits');
  const session = {map: credits.map, recordedAt: credits.recorded_at};
  const title = (session.map ?? 'MAP UNKNOWN') + '\n' + demoPaperClock(session, 'UTC').title;
  return {session, layoutOptions: {title: '', showEvents, fullDemoTimeline: true, credits: {title, cast: credits.cast}}};
}

/** Only the first PDF content stream stays uncompressed. Dates use an equal
 * number of fixed-width Noto glyph IDs, so substituting one never moves other
 * text or changes a PDF object length, offset, or cross-reference table. */
export function beginDemoCover(doc, page, session) {
  const title = demoPaperClock(session, 'UTC').title;
  const element = page.elements.findIndex((item, i, elements) => item.kind === 'text' &&
    item.part === 'front' && item.text === title && elements[i + 1]?.text === 'STARRING:' &&
    elements[i + 1].y === item.y + 41);
  if (element < 0) throw Error('Missing canonical UTC cover date');
  if (!session.recordedAt) return undefined;
  return { element, glyphs: dateGlyphs(doc), title };
}

/** The font encoder belongs to the pinned LAN producer. Callers verify its
 * actual emitted text operand before recording any seek position for serving. */
function dateGlyphs(doc) {
  const glyphs = {};
  for (const char of alphabet) {
    const [codes, positions] = doc._font.encode(char, []);
    if (codes.length !== 1 || !/^[a-f0-9]{4}$/i.test(codes[0]) || positions[0].xAdvance !== positions[0].advanceWidth)
      throw Error('Unsupported PDF date glyph encoding');
    glyphs[char] = codes[0];
  }
  return glyphs;
}

/** Actor-sides map headings start with a UTC session clock. Pages holding a
 * known clock stay uncompressed and mark each heading, so the server can
 * substitute the viewer's equal-width clock without moving any PDF object. */
export function headingDates(page) {
  const dates = new Map();
  for (const [index, item] of page.elements.entries()) {
    if (item.kind !== 'text' || item.recordedAt === undefined) continue;
    const clock = demoPaperClock({ map: null, recordedAt: item.recordedAt }, 'UTC').title;
    if (item.part !== 'scene' || clock.length !== 17 || !item.text.startsWith(clock + ' '))
      throw Error('Invalid dated map heading');
    dates.set(index, { recordedAt: item.recordedAt, clock });
  }
  return dates;
}

export function markHeadingDate(doc) { doc.addContent(headingMarker); }

/** Locate every marked clock in the completed file, in page order. A single
 * pass keeps a bounded window, never the whole document. */
export async function finishHeadingDates(path, doc, expected) {
  if (!expected.length) return undefined;
  if (expected.length > maxHeadingDates) throw Error('Too many dated map headings');
  const glyphs = dateGlyphs(doc), fields = [];
  const file = await open(path, 'r');
  try {
    const chunk = Buffer.alloc(1024 * 1024), overlap = 2048;
    let carry = '', base = 0, position = 0;
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      const text = carry + chunk.subarray(0, bytesRead).toString('latin1');
      let from = 0;
      for (;;) {
        const start = text.indexOf(headingMarker + '\n', from);
        // Leave a marker whose operand may continue in the next chunk.
        if (start < 0 || (bytesRead && start > text.length - overlap)) break;
        const date = expected[fields.length];
        if (!date) throw Error('Unexpected dated map heading marker');
        const operand = '[<' + [...date.clock].map(c => glyphs[c]).join('');
        const at = text.indexOf(operand, start);
        if (at < 0 || at - start > 1024 || !/^[a-f0-9>]$/i.test(text[at + operand.length] ?? ''))
          throw Error('PDF heading text encoding changed');
        fields.push({ offset: base + at + 2, recordedAt: date.recordedAt });
        from = start + 1;
      }
      if (!bytesRead) break;
      position += bytesRead;
      const keep = Math.max(from, text.length - overlap);
      base += keep; carry = text.slice(keep);
    }
  } finally { await file.close(); }
  if (fields.length !== expected.length) throw Error('Missing dated map heading marker');
  return { glyphs, fields };
}

export function markDemoDate(doc) { doc.addContent(marker); }

export async function finishDemoCover(path, session, field) {
  const cover = { map: session.map, recordedAt: session.recordedAt };
  if (!field) return cover;
  const file = await open(path, 'r');
  try {
    const prefix = Buffer.alloc(Math.min((await file.stat()).size, prefixLimit));
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const head = prefix.subarray(0, bytesRead).toString('latin1');
    const start = head.indexOf(marker + '\n');
    if (start < 0) throw Error('Missing first-sheet PDF marker');
    const operand = '[<' + [...field.title].map(c => field.glyphs[c]).join('') + '> 0] TJ';
    const at = head.indexOf(operand, start);
    if (at < 0 || at - start > 1024) throw Error('PDF cover text encoding changed');
    return { ...cover, dateField: {element: field.element, offset: at + 2, glyphs: field.glyphs} };
  } finally { await file.close(); }
}
