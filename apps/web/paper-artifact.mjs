// LAN-only producer. PDFKit receives positioned commands, never source layout.
import { PDFDocument } from 'pdfkit';
import { guardPdfkitFont } from './fontkit-gpos-anchor-guard.mjs';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { demoPaperOptions, beginDemoCover, markDemoDate, finishDemoCover, headingDates, markHeadingDate,
  finishHeadingDates, maxHeadingDates } from './demo-paper-cover.mjs';
import { requirePublicOrigin } from './src/public-origin.ts';
import { streamScreenplayLayout } from './src/screenplay-pdf.ts';

const compress = promisify(gzip);
const emptyEntry = 0xffffffff;
export const pageIndexRecordBytes = 24;

/** Match jsPDF's anchor coordinates, 1x leading and unshaped glyph advances. */
export function drawPaperPage(doc, page, demoSession) {
  const compress = doc.compress, dates = headingDates(page);
  // PDFKit creates the content reference and writes the page transform during
  // addPage. Set its compression mode before that first write.
  if (demoSession?.recordedAt || dates.size) doc.compress = false;
  try { doc.addPage({ size: [612, 792], margin: 0 }); }
  finally { doc.compress = compress; }
  const field = demoSession ? beginDemoCover(doc, page, demoSession) : undefined;
  for (const [index, item] of page.elements.entries()) {
    if (field?.element === index) markDemoDate(doc);
    if (dates.has(index)) markHeadingDate(doc);
    if (item.kind === 'text') {
      doc.fontSize(item.fontSize).fillColor('black');
      const options = { lineBreak: false, baseline: 'alphabetic', features: [] };
      const width = doc.widthOfString(item.text, options);
      const x = item.x - (item.align === 'right' ? width : item.align === 'center' ? width / 2 : 0);
      // jsPDF top with lineHeightFactor=1 adds exactly one em, independent of
      // font ascender. PDFKit's native top baseline uses the font ascender.
      doc.text(item.text, x, item.y + (item.baseline === 'top' ? item.fontSize : 0), options);
    } else if (item.kind === 'image') {
      doc.image(item.data, item.x, item.y, { width: item.width, height: item.height });
    } else if (item.kind === 'link') {
      doc.link(item.x, item.y, item.width, item.height, item.url);
    } else throw Error('Unknown positioned page command');
  }
  // PDFKit defaults to flush-on-addPage. Flush now so the consumer's await
  // applies backpressure before another physical page is formatted.
  doc.flushPages();
  return { field, dates: [...dates.values()] };
}

const maxContentsItems = 50000, maxContentsLabel = 512;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** The trailer /ID PDFKit would otherwise hash from the wall-clock creation
 * time: 16 bytes (PDFKit's MD5 length) derived from the identity pins, so a
 * re-render of one scope is byte-identical and every scope's ID differs. */
export function paperFileId(pins) {
  return new Uint8Array(createHash('sha256').update('paper-pdf-id\0').update(canonicalJson(pins)).digest().subarray(0, 16));
}

/** CreationDate is the latest recording time the book shows (the demo cover
 * or a dated session heading), or the Unix epoch for an undated book. */
export function paperCreationDate(demoSession, contents) {
  const times = [demoSession?.recordedAt, ...contents.map(item => item.recordedAt)]
    .filter(value => typeof value === 'string').map(Date.parse).filter(Number.isFinite);
  return new Date(times.length ? Math.max(...times) : 0);
}

function validatePins(pins, layoutOptions) {
  if (!pins || pins.version !== 1 || !/^[a-f0-9]{64}$/.test(pins.publicationId) ||
      !/^[a-f0-9]{64}$/.test(pins.sourcePublicationId) || typeof pins.policyRevision !== 'string' ||
      !pins.policyRevision || !/^[a-f0-9]{64}$/.test(pins.sourceDigest) ||
      !/^[a-f0-9]{64}$/.test(pins.layoutDigest) || !pins.scope ||
      !['expanded', 'compact'].includes(pins.variant) ||
      (pins.variant === 'expanded') !== layoutOptions.showEvents ||
      !!pins.scope.sides !== !!layoutOptions.actorSides ||
      pins.scope.steamId !== layoutOptions.featuredSteamId ||
      ![pins.scope.steamId, pins.scope.demoId].some(Boolean)) throw Error('Invalid artifact identity pins');
}

/** Inputs must already use the public projection. Source originals stay private.
 * Only one source batch, formatter window, physical page and gzip member are
 * retained. PDFKit keeps its normal compact PDF cross-reference/page metadata.
 * Failed/cancelled builds remove their staging directory; existing outputs are
 * never overwritten. The completed directory is installed with one rename. */
export async function producePaperArtifact({ batches, font, layoutOptions, pins, outDir,
  expectedEntries, demoCredits, publicOrigin = layoutOptions?.publicOrigin, signal = new AbortController().signal }) {
  publicOrigin = requirePublicOrigin(publicOrigin);
  if (layoutOptions?.publicOrigin !== undefined && layoutOptions.publicOrigin !== publicOrigin)
    throw Error('Artifact public origin differs');
  let demoSession;
  if (pins?.scope?.demoId && !pins.scope.steamId) {
    const demo = demoPaperOptions(demoCredits, pins.variant === 'expanded');
    demoSession = demo.session; layoutOptions = demo.layoutOptions;
  }
  layoutOptions = { ...layoutOptions, publicOrigin };
  validatePins(pins, layoutOptions);
  if (!Number.isSafeInteger(expectedEntries) || expectedEntries < 0 || expectedEntries >= emptyEntry)
    throw Error('Expected source entry count required');
  signal.throwIfAborted();
  let dateField;
  // The PDF reserves the existing portrait column. The live cast sheet uses
  // the current avatar endpoint for these roster IDs when the sheet is open.
  const castIds = new Set(demoSession ? layoutOptions.credits.cast.map(member => member.steam_id) : []);
  const staging = `${outDir}.building`;
  await mkdir(dirname(outDir), { recursive: true, mode: 0o700 });
  // mkdir is exclusive: another run's staging data is never removed.
  await mkdir(staging, { mode: 0o700 });
  let pagesFile, indexFile, entryPagesFile, doc, pdfDone;
  const started = performance.now();
  const pageCommandsDigest = createHash('sha256');
  let totalEntries = 0, totalPages = 0, offset = 0, maxPageBytes = 0, peakRss = process.memoryUsage().rss;
  // Contents stops and dated heading positions are small per demo or round;
  // they are bounded and written once the book is complete.
  const contents = [], dates = [];
  try {
    try { await stat(outDir); throw Error('Artifact output already exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    pagesFile = await open(`${staging}/pages.bin`, 'wx', 0o600);
    indexFile = await open(`${staging}/page-index.bin`, 'wx', 0o600);
    entryPagesFile = await open(`${staging}/entry-pages.bin`, 'wx+', 0o600);
    await entryPagesFile.truncate(expectedEntries * 4);
    doc = new PDFDocument({ autoFirstPage: false, bufferPages: false, compress: true, font: Buffer.from(font),
      info: { Title: layoutOptions.actorSides ? 'Actor sides' : 'Screenplay', Creator: 'The Golden Frying Panopticon',
        CreationDate: new Date(0) } });
    // Before any text is shaped: a NULL GPOS anchor in the font must skip the
    // mark attachment, not throw (see fontkit-gpos-anchor-guard.mjs).
    guardPdfkitFont(doc);
    // PDFKit writes the Info dictionary and trailer at end(), so CreationDate
    // is set just before it from the book's content. PDFKit (0.20.2, locked)
    // reads _id only for the trailer and for encryption, which books never use.
    doc._id = paperFileId(pins);
    pdfDone = pipeline(doc, createWriteStream(`${staging}/document.pdf`, { flags: 'wx', mode: 0o600 }), { signal });
    // Observe early stream failures immediately, even while source awaits IO.
    let streamError;
    pdfDone.catch(error => { streamError = error; });
    async function* countedBatches() {
      for await (const batch of batches) {
        signal.throwIfAborted();
        if (batch.length > 250) throw Error('Source batches must contain at most 250 entries');
        totalEntries += batch.length;
        if (totalEntries > expectedEntries) throw Error('Source count exceeds pinned count');
        yield batch;
      }
    }
    const count = await streamScreenplayLayout(countedBatches(), font, { ...layoutOptions, timeZone: 'UTC' }, signal, async page => {
      signal.throwIfAborted();
      if (streamError) throw streamError;
      if (page.number !== ++totalPages || totalPages >= emptyEntry) throw Error('Invalid physical page number');
      if (castIds.size) {
        const slots = [];
        for (const item of page.elements) {
          if (item.kind !== 'link') continue;
          const prefix = publicOrigin + '/#speaker/';
          const suffix = item.url.startsWith(prefix) ? item.url.slice(prefix.length) : '';
          const id = /^\d{17}$/.test(suffix) ? suffix : undefined;
          if (id && castIds.delete(id)) slots.push({steamId:id, x:108, y:item.y, size:layoutOptions.credits.cast.length > 28 ? 11 : 20});
        }
        if (slots.length) page.castAvatars = slots;
      }
      const raw = Buffer.from(JSON.stringify(page));
      pageCommandsDigest.update(raw).update('\n');
      if (raw.length > 4 * 1024 * 1024) throw Error('Physical page exceeds artifact byte limit');
      maxPageBytes = Math.max(maxPageBytes, raw.length);
      const member = await compress(raw);
      const bodyIndices = page.elements.filter(item => item.kind === 'text' && item.part === 'body')
        .flatMap(item => item.entryIndices ?? (item.entryIndex === null ? [] : [item.entryIndex]));
      const allIndices = new Set(page.elements.filter(item => item.kind === 'text')
        .flatMap(item => item.entryIndices ?? (item.entryIndex === null ? [] : [item.entryIndex])));
      if (allIndices.size > 10000 || [...allIndices].some(i => !Number.isSafeInteger(i) || i < 0 || i >= expectedEntries))
        throw Error('Invalid physical page source ordinals');
      const record = Buffer.alloc(pageIndexRecordBytes);
      record.writeBigUInt64LE(BigInt(offset));
      record.writeUInt32LE(member.length, 8);
      record.writeUInt32LE(bodyIndices.length ? Math.min(...bodyIndices) : emptyEntry, 12);
      record.writeUInt32LE(bodyIndices.length ? Math.max(...bodyIndices) : emptyEntry, 16);
      await pagesFile.writeFile(member);
      await indexFile.writeFile(record);
      const firstPage = Buffer.alloc(4);
      for (const ordinal of new Set(bodyIndices)) {
        await entryPagesFile.read(firstPage, 0, 4, ordinal * 4);
        if (!firstPage.readUInt32LE()) {
          firstPage.writeUInt32LE(page.number);
          await entryPagesFile.write(firstPage, 0, 4, ordinal * 4);
        }
      }
      offset += member.length;
      const drawn = drawPaperPage(doc, page, demoSession && page.number === 1 ? demoSession : undefined);
      if (demoSession && page.number === 1) dateField = drawn.field;
      dates.push(...drawn.dates);
      if (dates.length > maxHeadingDates) throw Error('Too many dated map headings');
      if (contents.length > maxContentsItems) throw Error('Too many contents stops');
      // Let the pipe drain. PDFKit is a readable and can queue a page, but the
      // producer must not run synchronously ahead of disk/network backpressure.
      await new Promise(resolve => setImmediate(resolve));
      while (doc.readableLength > doc.readableHighWaterMark) {
        signal.throwIfAborted();
        if (streamError) throw streamError;
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, contents);
    if (count !== totalPages || totalEntries !== expectedEntries) throw Error('Incomplete pinned source');
    if (contents.length > maxContentsItems || contents.some(item => item.label.length > maxContentsLabel ||
      item.pageNumber < 1 || item.pageNumber > totalPages || item.entryIndex >= totalEntries)) throw Error('Invalid contents stops');
    doc.info.CreationDate = paperCreationDate(demoSession, contents);
    doc.end();
    await pdfDone;
    await pagesFile.sync(); await indexFile.sync(); await entryPagesFile.sync();
    await pagesFile.close(); pagesFile = undefined;
    await indexFile.close(); indexFile = undefined;
    await entryPagesFile.close(); entryPagesFile = undefined;
    const pdfBytes = (await stat(`${staging}/document.pdf`)).size;
    const cover = demoSession ? await finishDemoCover(`${staging}/document.pdf`, demoSession, dateField) : undefined;
    const headings = await finishHeadingDates(`${staging}/document.pdf`, doc, dates);
    const manifest = { ...pins, totalPages, totalEntries, pdfBytes, ...(cover && {cover}) };
    await writeFile(`${staging}/manifest.json`, `${JSON.stringify(manifest)}\n`, { flag: 'wx', mode: 0o600 });
    const contentsFile = `${JSON.stringify({ version: 1, items: contents, ...(headings && { headingDates: headings }) })}\n`;
    await writeFile(`${staging}/contents.json`, contentsFile, { flag: 'wx', mode: 0o600 });
    const receipt = { totalPages, totalEntries, pdfBytes, pageBytes: offset, contentsItems: contents.length,
      contentsBytes: Buffer.byteLength(contentsFile), headingDates: dates.length,
      indexBytes: totalPages * pageIndexRecordBytes, entryIndexBytes: totalEntries * 4, maxPageBytes, peakRss,
      pageCommandsDigest: pageCommandsDigest.digest('hex'),
      elapsedMs: Math.round(performance.now() - started) };
    await writeFile(`${staging}/build-receipt.json`, `${JSON.stringify(receipt)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(staging, outDir);
    return receipt;
  } catch (error) {
    doc?.destroy(error);
    await pdfDone?.catch(() => {});
    await pagesFile?.close(); await indexFile?.close(); await entryPagesFile?.close();
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** One NDJSON record per already-authorized entry; never collect the book. */
export async function* paperInputBatches(path, normalize = entry => entry, signal) {
  const input = createReadStream(path, { encoding: 'utf8', signal });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    let batch = [];
    for await (const line of lines) {
      signal?.throwIfAborted();
      if (Buffer.byteLength(line) > 4 * 1024 * 1024) throw Error('Source record exceeds byte limit');
      batch.push(normalize(JSON.parse(line)));
      if (batch.length === 250) { yield batch; batch = []; }
    }
    if (batch.length) yield batch;
  } finally { lines.close(); input.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const signal = new AbortController();
  process.once('SIGINT', () => signal.abort());
  process.once('SIGTERM', () => signal.abort());
  let normalize;
  if (config.publicProjectionModule) {
    const { publicVoice, publicChat, publicEvent } = await import(pathToFileURL(resolve(config.publicProjectionModule)).href);
    normalize = entry => entry.type === 'voice'
      ? { type: 'voice', role: entry.line.steam_id === config.pins.scope.steamId ? 'own' : 'cue', line: { ...publicVoice(entry.line, ''), audio_url: '' } }
      : entry.type === 'chat' ? { type: 'chat', chat: publicChat(entry.chat) }
      : { type: 'event', event: publicEvent(entry.event, true) };
  }
  const receipt = await producePaperArtifact({ ...config, signal: signal.signal,
    batches: paperInputBatches(config.input, normalize, signal.signal), font: await readFile(config.font) });
  console.log(JSON.stringify(receipt));
}
