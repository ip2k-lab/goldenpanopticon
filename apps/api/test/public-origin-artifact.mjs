import test from 'node:test';
import assert from 'node:assert/strict';

test('offline synthetic-origin PDF and cast page pass the paired file validator', async t => {
  const { mkdir, mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { join, resolve } = await import('node:path');
  const { gunzipSync } = await import('node:zlib');
  const { ScreenplayPaperFiles } = await import('../dist/screenplay-paper.js');
  const producerUrl = new URL('../../web/paper-artifact.mjs', import.meta.url).href;
  const { producePaperArtifact } = await import(producerUrl);
  const origin = 'https://papers.example.invalid:8443', steam = '76561198000000001';
  const scratch = resolve('test/.scratch/public-origin');
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(scratch, 'run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publication = 'a'.repeat(64), layout = 'b'.repeat(64);
  const generation = join(root, publication, layout);
  const directory = join(generation, 'demos', 'synthetic', 'expanded');
  const pins = { version: 1, publicationId: publication, sourcePublicationId: 'c'.repeat(64),
    sourceDigest: 'd'.repeat(64), layoutDigest: layout, policyRevision: 'synthetic',
    scope: { demoId: 'synthetic' }, variant: 'expanded' };
  const font = await readFile(new URL('../../web/src/assets/fonts/NotoSansMono-Regular.ttf', import.meta.url));
  const entry = { type: 'voice', line: { clip_id: 'synthetic', demo_id: 'synthetic', steam_id: steam,
    speaker_name: 'Synthetic actor', transcript: 'Synthetic line.', source_ordinal: 0,
    recorded_at: null, round_time_ms: null, audio_url: '', words: [] } };
  await producePaperArtifact({ batches: [[entry]], font, publicOrigin: origin, pins, outDir: directory,
    expectedEntries: 1, demoCredits: { map: 'cp_synthetic', recorded_at: null,
      cast: [{ steam_id: steam, name: 'Synthetic actor', classes: ['Scout'] }] } });
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  await writeFile(join(generation, 'binding.json'), JSON.stringify(pins), { mode: 0o600 });
  const files = new ScreenplayPaperFiles(root, layout, origin, process.getuid());
  const selected = await files.manifest(publication, pins.scope, 'expanded');
  const page = await files.page(selected.directory, selected.manifest, { page: 2 });
  assert.equal(page.page.castAvatars?.[0].steamId, steam);
  assert.ok(page.page.elements.some(item => item.kind === 'link' && item.url === origin + '/#speaker/' + steam));
  const pdf = await readFile(join(directory, 'document.pdf'));
  assert.ok(pdf.includes(Buffer.from(origin + '/#speaker/' + steam)));
  assert.ok(!pdf.includes(Buffer.from('https://other.example.invalid')));
  const wrong = new ScreenplayPaperFiles(root, layout, 'https://other.example.invalid', process.getuid());
  await assert.rejects(wrong.page(selected.directory, manifest, { page: 2 }));
  // The persisted command stream contains the same origin, independently of PDF metadata.
  const data = await readFile(join(directory, 'pages.bin'));
  const index = await readFile(join(directory, 'page-index.bin'));
  const offset = Number(index.readBigUInt64LE(24)), length = index.readUInt32LE(32);
  assert.ok(gunzipSync(data.subarray(offset, offset + length)).includes(Buffer.from(origin)));
});

test('produced actor sides contents and dated headings localize through the paper reader', async t => {
  const { mkdir, mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { join, resolve } = await import('node:path');
  const { ScreenplayPaperFiles, localizePaperPage } = await import('../dist/screenplay-paper.js');
  const { demoPaperClock } = await import('../dist/demo-paper-clock.js');
  const { producePaperArtifact } = await import(new URL('../../web/paper-artifact.mjs', import.meta.url).href);
  const origin = 'https://papers.example.invalid', steam = '76561198000000001', zone = 'America/Los_Angeles';
  const scratch = resolve('test/.scratch/public-origin');
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(scratch, 'sides-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publication = 'a'.repeat(64), layout = 'b'.repeat(64), generation = join(root, publication, layout);
  const pins = { version: 1, publicationId: publication, sourcePublicationId: 'c'.repeat(64), sourceDigest: 'd'.repeat(64),
    layoutDigest: layout, policyRevision: 'synthetic', scope: { steamId: steam, sides: true }, variant: 'expanded' };
  const sessions = [['demo-a', 'cp_alpha', '2026-01-02T00:05:00Z'], ['demo-b', 'pl_beta', '2026-03-04T18:45:00Z'], ['demo-c', null, null]];
  let ordinal = 0;
  const batches = [sessions.flatMap(([demo, map, recordedAt]) => Array.from({ length: 3 }, () => ({ type: 'voice', role: 'own', line: {
    clip_id: 'clip-' + ordinal, demo_id: demo, steam_id: steam, speaker_name: 'Synthetic actor', transcript: 'Synthetic line.',
    source_ordinal: ordinal++, recorded_at: recordedAt, round_time_ms: null, audio_url: '', words: [], map } })))];
  const directory = join(generation, 'actors', steam, 'expanded');
  await producePaperArtifact({ batches, font: await readFile(new URL('../../web/src/assets/fonts/NotoSansMono-Regular.ttf', import.meta.url)),
    pins, outDir: directory, expectedEntries: 9,
    layoutOptions: { publicOrigin: origin, title: 'Actor sides', actorSides: true, featuredSteamId: steam, showEvents: true } });
  await writeFile(join(generation, 'binding.json'), JSON.stringify(pins), { mode: 0o600 });
  const files = new ScreenplayPaperFiles(root, layout, origin, process.getuid());
  const { manifest, directory: key } = await files.manifest(publication, pins.scope, 'expanded');
  const contents = await files.contents(key, manifest);
  assert.deepEqual(contents.items.map(item => [item.kind, item.label, item.recordedAt, item.entryIndex]),
    [['map', 'cp_alpha', sessions[0][2], 0], ['map', 'pl_beta', sessions[1][2], 3], ['map', 'MAP UNKNOWN', null, 6]]);
  assert.equal(contents.headingDates.fields.length, 2);
  // Pages: each dated heading starts with the UTC clock and takes the viewer's.
  const headings = [];
  for (let number = 1; number <= manifest.totalPages; number++) {
    const { page } = await files.page(key, manifest, { page: number });
    localizePaperPage(page, zone);
    headings.push(...page.elements.filter(e => e.kind === 'text' && e.part === 'scene').map(e => e.text));
  }
  assert.deepEqual(headings, ['01 JAN 2026 16:05 CP_ALPHA', '04 MAR 2026 10:45 PL_BETA', 'RECORDING TIME UNKNOWN MAP UNKNOWN']);
  // PDF: the produced offsets hold the canonical glyphs and are substituted in place.
  const canonical = await readFile(join(directory, 'document.pdf'));
  const chunks = [];
  for await (const chunk of await files.pdf(key, manifest, zone, contents.headingDates)) chunks.push(chunk);
  const served = Buffer.concat(chunks), { glyphs, fields } = contents.headingDates;
  const encode = text => Buffer.from([...text].map(c => glyphs[c]).join(''));
  assert.equal(served.length, canonical.length);
  for (const { offset, recordedAt } of fields) {
    assert.deepEqual(canonical.subarray(offset, offset + 68), encode(demoPaperClock({ map: null, recordedAt }, 'UTC').title));
    assert.deepEqual(served.subarray(offset, offset + 68), encode(demoPaperClock({ map: null, recordedAt }, zone).title));
  }
  const outside = (buffer) => Buffer.concat([buffer.subarray(0, fields[0].offset), buffer.subarray(fields[0].offset + 68, fields[1].offset), buffer.subarray(fields[1].offset + 68)]);
  assert.deepEqual(outside(served), outside(canonical), 'no byte outside the clock fields changes');
});
