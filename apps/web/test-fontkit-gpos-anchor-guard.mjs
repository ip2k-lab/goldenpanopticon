// fontkit GPOS NULL-anchor guard. Synthetic codepoints only.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PDFDocument } from 'pdfkit';
import { expectedGposSource, guardGposAnchorPrototype, guardPdfkitFont } from './fontkit-gpos-anchor-guard.mjs';
import { producePaperArtifact } from './paper-artifact.mjs';

const font = await readFile(new URL('./src/assets/fonts/NotoSansMono-Regular.ttf', import.meta.url));
const s = (...codePoints) => String.fromCodePoint(...codePoints);
const paperOptions = { lineBreak: false, baseline: 'alphabetic', features: [] };
function paperDoc() {
  const doc = new PDFDocument({ autoFirstPage: false, compress: true, font: Buffer.from(font) });
  doc.on('data', () => {});
  doc.addPage({ size: [612, 792], margin: 0 });
  return doc.fontSize(10).fillColor('black');
}
const shape = text => {
  const run = paperDoc()._font.font.layout(text, []);
  return { glyphs: run.glyphs.map(g => g.id), positions: run.positions.map(p => ({ ...p })) };
};

// Base + mark pairs whose `mark` lookup Anchor is NULL in NotoSansMono:
// overlay marks on most letters, U+0315/U+031A after ccmp's dotless i,
// spacing accents with below marks, and Latin-1 bases with U+0315/031A/0358.
const triggers = [s(0x41, 0x334), s(0x41, 0x335), s(0x41, 0x336), s(0x41, 0x337), s(0x41, 0x338), s(0x61, 0x336),
  s(0x41, 0x301, 0x336), 'ab c' + s(0x336) + ' d', s(0x69, 0x315), s(0x6A, 0x31A), s(0xA8, 0x316), s(0x2C7, 0x323),
  s(0xEC, 0x315), s(0xE6, 0x31A), s(0xDF, 0x358)];
// Marks with real anchors (mark and mkmk), unmapped codepoints, plain text.
const controls = ['The quick brown fox jumps over the lazy dog.', 'Café naïve ÀÉÎÕÜ ß', s(0x65, 0x301),
  s(0x41, 0x301, 0x302), s(0x45, 0x323, 0x302), s(0x44, 0x334), s(0x4F, 0x336), s(0x20, 0x334), s(0x334) + 'x',
  'Привет Ελληνικά', s(0x2665, 0x1F451, 0x2122, 0x5D4, 0x6F22)];

// 1. Unguarded fontkit 2.0.4 throws on every trigger. This runs first: the
//    guard patches a prototype shared by the whole process.
const before = new Map(controls.map(text => [text, shape(text)]));
for (const text of triggers)
  assert.throws(() => paperDoc().widthOfString(text, paperOptions), /reading 'xCoordinate'/,
    `unguarded trigger ${[...text].map(c => c.codePointAt(0).toString(16))}`);

// 2. The guard fails loudly when fontkit's internals are not the ones it patches.
assert.throws(() => guardGposAnchorPrototype(undefined), /no GPOS processor prototype/);
assert.throws(() => guardGposAnchorPrototype({}), /applyAnchor is not the fontkit 2\.0\.4 method/);
const real = Object.getPrototypeOf(paperDoc()._font.font._layoutEngine.engine.GPOSProcessor);
const fake = { applyAnchor: real.applyAnchor, applyLookup() { return false; } };
assert.throws(() => guardGposAnchorPrototype(fake), /applyLookup is not the fontkit 2\.0\.4 method/);
const reshaped = { applyAnchor(markRecord, baseAnchor) { return [markRecord, baseAnchor]; }, applyLookup: real.applyLookup };
assert.throws(() => guardGposAnchorPrototype(reshaped), /applyAnchor is not the fontkit 2\.0\.4 method/);
// Inherited methods are not patched in place: the guard needs the defining prototype.
assert.throws(() => guardGposAnchorPrototype(Object.create(real)), /applyAnchor is not/);
assert.throws(() => guardPdfkitFont(new PDFDocument({ autoFirstPage: false })), /no fontkit GPOS processor/);
assert.throws(() => guardPdfkitFont(undefined), /no fontkit GPOS processor/);
assert.deepEqual(Object.keys(expectedGposSource).sort(), ['applyAnchor', 'applyLookup']);

// 3. The producer installs the guard itself: nothing in this test has patched
//    fontkit yet, and the book carries triggers in body text, a speaker name, the
//    map name and the cast sheet.
const unguarded = real.applyAnchor;
const root = resolve(process.env.PAPER_TEST_ROOT || '.scratch/paper-artifact-tests');
await mkdir(root, { recursive: true, mode: 0o700 });
const run = await mkdtemp(join(root, 'gpos-guard-'));
try {
  const actor = '76561198000000001';
  const entries = triggers.map((text, i) => ({ type: 'voice', role: 'own', line: { clip_id: `synthetic-${i}`,
    demo_id: 'synthetic', speaker_name: 'Synthetic ' + s(0x41, 0x336), steam_id: actor, transcript: `Line ${text} end`,
    recorded_at: null, round_time_ms: null, source_ordinal: i, audio_url: '', words: [] } }));
  const demoCredits = { map: 'cp_' + s(0x69, 0x315), recorded_at: '2026-01-01T00:05:00Z',
    cast: [{ steam_id: actor, name: 'Synthetic ' + s(0x6E, 0x334), classes: ['Scout'] }] };
  const pins = { version: 1, publicationId: 'a'.repeat(64), sourcePublicationId: 'b'.repeat(64),
    policyRevision: 'synthetic-policy', sourceDigest: 'c'.repeat(64), layoutDigest: 'd'.repeat(64),
    scope: { demoId: 'fixture' }, variant: 'compact' };
  const receipt = await producePaperArtifact({ publicOrigin: 'https://papers.example.invalid', batches: [entries], font,
    demoCredits, pins, outDir: join(run, 'demo'), expectedEntries: entries.length });
  assert.equal(receipt.totalEntries, entries.length);
  assert.ok(receipt.totalPages >= 2);
  assert.match((await readFile(join(run, 'demo', 'document.pdf'))).subarray(0, 8).toString('latin1'), /^%PDF-/);
} finally { await rm(run, { recursive: true, force: true }); }
assert.notEqual(real.applyAnchor, unguarded, 'producePaperArtifact installed the guard');

// 4. Install on PDFKit's own fontkit instance; a second install is a no-op.
const doc = paperDoc();
const proto = guardPdfkitFont(doc);
assert.equal(proto, real, 'guard patches the prototype behind the PDFKit document font');
const guarded = proto.applyAnchor;
assert.notEqual(guarded, unguarded);
assert.equal(guardPdfkitFont(paperDoc()), proto);
assert.equal(guardGposAnchorPrototype(proto), proto);
assert.equal(proto.applyAnchor, guarded, 'idempotent');

// 5. Triggers render; the mark keeps its unattached position, as in HarfBuzz.
for (const text of triggers) {
  const page = paperDoc();
  assert.ok(page.widthOfString(text, paperOptions) > 0);
  page.text(text, 10, 10, paperOptions);
  page.end();
}
const overlay = shape(s(0x41, 0x334));
assert.equal(overlay.glyphs.length, 2);
assert.deepEqual(overlay.positions[0], shape('A').positions[0], 'base glyph unchanged');
assert.equal(overlay.positions[1].xOffset, 0, 'NULL anchor: no attachment offset');
assert.equal(overlay.positions[1].yOffset, 0, 'NULL anchor: no attachment offset');

// 6. Text that never meets a NULL anchor shapes exactly as before, including
//    marks that do attach.
for (const text of controls) assert.deepEqual(shape(text), before.get(text), `control ${text.length} chars`);
assert.notEqual(shape(s(0x44, 0x334)).positions[1].xOffset, 0, 'a real anchor still attaches');

// 7. The guard leaves applyLookup returning true after a skipped attachment,
//    so later subtables of that lookup are not tried. That only matches
//    HarfBuzz while every lookup with a NULL anchor has a single subtable.
const gpos = paperDoc()._font.font.GPOS;
const nullLookups = [];
for (let i = 0; i < gpos.lookupList.length; i++) {
  const lookup = gpos.lookupList.get(i);
  const tables = lookup.subTables.map(table => lookup.lookupType === 9 ? table.extension : table);
  const type = lookup.lookupType === 9 ? lookup.subTables[0].lookupType : lookup.lookupType;
  const rows = table => type === 4 ? table.baseArray : type === 6 ? table.mark2Array
    : type === 5 ? table.ligatureArray.flat() : [];
  const marks = table => type === 6 ? table.mark1Array : [4, 5].includes(type) ? table.markArray : [];
  if (tables.some(table => rows(table).some(row => row.some(anchor => anchor == null)) ||
    marks(table).some(record => record.markAnchor == null))) nullLookups.push({ i, type, subTables: tables.length });
}
assert.deepEqual(nullLookups, [{ i: 1, type: 4, subTables: 1 }], 'NULL-anchor lookups in NotoSansMono');

console.log(JSON.stringify({ ok: true, triggers: triggers.length, controls: controls.length }));
