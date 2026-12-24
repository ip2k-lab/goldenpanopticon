import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { producePaperArtifact } from './paper-artifact.mjs';
import { createScreenplayLayout, screenplayLayoutPdf } from './src/screenplay-pdf.ts';

const root = resolve(process.env.PAPER_TEST_ROOT || '.scratch/paper-artifact-tests');
await mkdir(root, { recursive: true, mode: 0o700 });
const run = await mkdtemp(join(root, 'run-'));
try {
  const font = await readFile(new URL('./src/assets/fonts/NotoSansMono-Regular.ttf', import.meta.url));
  const actor = '76561198000000001';
  const entries = Array.from({ length: 530 }, (_, i) => ({ type: 'voice', role: 'own', line: {
    clip_id: `synthetic-${i}`, demo_id: 'synthetic', speaker_name: 'Synthetic actor', steam_id: actor,
    transcript: i === 250 ? 'Long word '.repeat(900) : `Synthetic line ${i}. Café Привет 12:34.`,
    recorded_at: null, round_time_ms: null, source_ordinal: i, audio_url: '',
    words: [{ word_index: 0, text: 'Synthetic', start_sample: 0, end_sample: 100, sample_rate: 100,
      playable: true, boundary_status: 'exact', start_seconds: 0 }]
  } }));
  const layoutOptions = { publicOrigin: "https://papers.example.invalid", title: 'Synthetic actor sides', actorSides: true, featuredSteamId: actor, showEvents: true };
  const pins = { version: 1, publicationId: 'a'.repeat(64), sourcePublicationId: 'b'.repeat(64),
    policyRevision: 'synthetic-policy', sourceDigest: 'c'.repeat(64), layoutDigest: 'd'.repeat(64),
    scope: { steamId: actor, sides: true }, variant: 'expanded' };
  async function* batches() { for (let i = 0; i < entries.length; i += 250) yield entries.slice(i, i + 250); }
  const output = join(run, 'artifact');
  const receipt = await producePaperArtifact({ publicOrigin: "https://papers.example.invalid", batches: batches(), font, layoutOptions, pins,
    outDir: output, expectedEntries: entries.length });
  const signal = new AbortController().signal;
  const oracle = await createScreenplayLayout(entries, font, layoutOptions, signal);
  assert.equal(receipt.totalPages, oracle.pages.length);
  const data = await readFile(join(output, 'pages.bin'));
  const index = await readFile(join(output, 'page-index.bin'));
  const entryPages = await readFile(join(output, 'entry-pages.bin'));
  assert.equal(index.length, oracle.pages.length * 24);
  assert.equal(entryPages.length, entries.length * 4);
  for (const [i, expected] of oracle.pages.entries()) {
    const record = index.subarray(i * 24, i * 24 + 24);
    const offset = Number(record.readBigUInt64LE());
    const length = record.readUInt32LE(8);
    assert.deepEqual(JSON.parse(gunzipSync(data.subarray(offset, offset + length))), JSON.parse(JSON.stringify(expected)));
    assert.equal(record.readUInt32LE(20), 0);
  }
  for (let i = 0; i < entries.length; i++) {
    const expected = oracle.pages.find(page => page.elements.some(item => item.kind === 'text' &&
      item.part === 'body' && (item.entryIndices ?? [item.entryIndex]).includes(i)))?.number ?? 0;
    assert.equal(entryPages.readUInt32LE(i * 4), expected);
  }
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest, { ...pins, totalPages: receipt.totalPages, totalEntries: entries.length, pdfBytes: receipt.pdfBytes });
  await assert.rejects(producePaperArtifact({ publicOrigin: "https://papers.example.invalid", batches: batches(), font, layoutOptions, pins,
    outDir: output, expectedEntries: entries.length }), /already exists/);
  await assert.rejects(producePaperArtifact({ publicOrigin: "https://papers.example.invalid", batches: batches(), font, layoutOptions, pins,
    outDir: join(run, 'incomplete'), expectedEntries: entries.length + 1 }), /Incomplete/);
  await assert.rejects(readFile(join(run, 'incomplete.building/manifest.json')), { code: 'ENOENT' });
  const hidden = [entries[0], { type: 'event', event: { event_id: 'synthetic-event', demo_id: 'synthetic',
    kind: 'player_hurt', demo_time_ms: null, participants: [] } }, entries[1]];
  const hiddenOutput = join(run, 'hidden');
  await producePaperArtifact({ publicOrigin: "https://papers.example.invalid", batches: [hidden], font,
    layoutOptions: { ...layoutOptions, showEvents: false }, pins: { ...pins, variant: 'compact' },
    outDir: hiddenOutput, expectedEntries: hidden.length });
  const hiddenIndex = await readFile(join(hiddenOutput, 'entry-pages.bin'));
  assert.ok(hiddenIndex.readUInt32LE(0) > 0);
  assert.equal(hiddenIndex.readUInt32LE(4), 0, 'hidden source ordinal has no physical body page');
  assert.ok(hiddenIndex.readUInt32LE(8) > 0, 'later ordinals remain immutable');
  const cancellation = new AbortController();
  async function* cancelledBatches() { yield entries.slice(0, 250); cancellation.abort(); yield entries.slice(250); }
  await assert.rejects(producePaperArtifact({ publicOrigin: "https://papers.example.invalid", batches: cancelledBatches(), font, layoutOptions, pins,
    signal: cancellation.signal, outDir: join(run, 'cancelled'), expectedEntries: entries.length }), { name: 'AbortError' });
  await assert.rejects(readFile(join(run, 'cancelled.building/manifest.json')), { code: 'ENOENT' });
  const demoOutput = join(run,'demo');
  const demoCredits={map:'cp_fixture',recorded_at:'2026-01-01T00:05:00Z',
    cast:[{steam_id:actor,name:'Synthetic actor',classes:['Scout']}]};
  const demoReceipt=await producePaperArtifact({ publicOrigin: "https://papers.example.invalid",batches:batches(),font,
    demoCredits,pins:{...pins,scope:{demoId:'fixture'}},outDir:demoOutput,expectedEntries:entries.length});
  const demoManifest=JSON.parse(await readFile(join(demoOutput,'manifest.json'),'utf8'));
  assert.equal(demoManifest.cover.recordedAt,demoCredits.recorded_at);
  const field=demoManifest.cover.dateField, book=await readFile(join(demoOutput,'document.pdf'));
  const encode=value=>[...value].map(c=>field.glyphs[c]).join('');
  assert.equal(book.toString('ascii',field.offset,field.offset+68),encode('01 JAN 2026 00:05'));
  const demoIndex=await readFile(join(demoOutput,'page-index.bin'));
  const demoData=await readFile(join(demoOutput,'pages.bin'));
  const castOffset=Number(demoIndex.readBigUInt64LE(24)),castLength=demoIndex.readUInt32LE(32);
  const castSheet=JSON.parse(gunzipSync(demoData.subarray(castOffset,castOffset+castLength)));
  assert.deepEqual(castSheet.castAvatars.map(slot=>slot.steamId),[actor]);
  assert(!castSheet.elements.some(item=>item.kind==='image'));
  const demoContents=JSON.parse(await readFile(join(demoOutput,'contents.json'),'utf8'));
  assert.deepEqual(demoContents.items.map(({kind,label})=>({kind,label})),[{kind:'map',label:'MAP UNKNOWN'}]);
  assert.equal(demoContents.headingDates,undefined,'full screenplays keep undated scene headings');

  // Multi-demo actor sides: every session heading is dated in UTC, marked in
  // an uncompressed content stream, and located for in-place localization.
  const sessions=[['demo-a','cp_alpha','2026-01-02T00:05:00Z'],['demo-b','pl_beta — lobby','2026-03-04T18:45:00Z'],
    ['demo-c','koth_\u{1F600}',null],['demo-d','cp_delta','2026-05-06T07:08:00Z']];
  const sidesEntries=sessions.flatMap(([demo,map,recorded],s)=>Array.from({length:s===1?140:3},(_,i)=>({type:'voice',role:'own',line:{
    clip_id:`${demo}-${i}`,demo_id:demo,speaker_name:'Synthetic actor',steam_id:actor,transcript:`Line ${i} of ${demo}.`,
    recorded_at:recorded,round_time_ms:null,source_ordinal:i,audio_url:'',words:[],map}})));
  async function* sidesBatches(){for(let i=0;i<sidesEntries.length;i+=100)yield sidesEntries.slice(i,i+100)}
  const sidesOutput=join(run,'sides');
  const sidesReceipt=await producePaperArtifact({publicOrigin:"https://papers.example.invalid",batches:sidesBatches(),font,layoutOptions,pins,
    outDir:sidesOutput,expectedEntries:sidesEntries.length});
  const sidesOracle=await createScreenplayLayout(sidesEntries,font,layoutOptions,signal);
  const sidesContents=JSON.parse(await readFile(join(sidesOutput,'contents.json'),'utf8'));
  assert.deepEqual(sidesContents.items,JSON.parse(JSON.stringify(sidesOracle.contents)));
  assert.deepEqual(sidesContents.items.map(item=>item.recordedAt),sessions.map(s=>s[2]));
  assert.equal(sidesReceipt.headingDates,3);
  const headings=sidesContents.headingDates,sidesPdf=await readFile(join(sidesOutput,'document.pdf'));
  assert.deepEqual(headings.fields.map(f=>f.recordedAt),sessions.map(s=>s[2]).filter(Boolean));
  assert.ok(headings.fields.every((f,i)=>!i||f.offset>headings.fields[i-1].offset));
  const glyphHex=value=>[...value].map(c=>headings.glyphs[c]).join('');
  for(const [i,f] of headings.fields.entries()){
    const clock=['02 JAN 2026 00:05','04 MAR 2026 18:45','06 MAY 2026 07:08'][i];
    assert.equal(sidesPdf.toString('ascii',f.offset,f.offset+68),glyphHex(clock));
  }
  // Two sessions share the first sheet; one dated sheet carries two markers.
  assert.deepEqual(sidesOracle.pages.map(page=>page.elements.filter(e=>e.kind==='text'&&e.recordedAt).length).filter(Boolean),[2,1]);
  // Reproducible books: the same pinned scope renders to identical bytes in
  // every file but the timing receipt, including the cover and heading-date
  // patches. The PDF's CreationDate is the book's latest recording time and
  // its /ID is derived from the pins, so different scopes get different IDs.
  const bookFiles=['document.pdf','manifest.json','pages.bin','page-index.bin','entry-pages.bin','contents.json'];
  const pdfId=pdf=>{const id=/\/ID \[<([0-9a-f]{32})> <\1>\]/.exec(pdf.toString('latin1'));assert.ok(id,'trailer /ID');return id[1];};
  const creation=pdf=>{const text=pdf.toString('latin1'),ref=/\/CreationDate (\d+) 0 R/.exec(text);assert.ok(ref,'CreationDate');
    return new RegExp(`\\n${ref[1]} 0 obj\\n\\(D:(\\d{14})Z\\)`).exec(text)?.[1];};
  for(const [name,first,again] of [
    ['demo',demoOutput,()=>producePaperArtifact({publicOrigin:"https://papers.example.invalid",batches:batches(),font,
      demoCredits,pins:{...pins,scope:{demoId:'fixture'}},outDir:join(run,'demo-again'),expectedEntries:entries.length})],
    ['sides',sidesOutput,()=>producePaperArtifact({publicOrigin:"https://papers.example.invalid",batches:sidesBatches(),font,layoutOptions,pins,
      outDir:join(run,'sides-again'),expectedEntries:sidesEntries.length})]]){
    await new Promise(resolve=>setTimeout(resolve,1100)); // a wall-clock date would now differ
    await again();
    for(const file of bookFiles)
      assert.ok((await readFile(join(first,file))).equals(await readFile(join(run,name+'-again',file))),`${name} ${file} reproducible`);
  }
  assert.equal(creation(book),'20260101000500','demo book dated by its recording');
  assert.equal(creation(sidesPdf),'20260506070800','sides book dated by its latest session');
  assert.equal(creation(await readFile(join(output,'document.pdf'))),'19700101000000','undated book uses the epoch');
  // The demo book, the actor's expanded sides and the compact variant carry
  // different pins. (The sides fixtures reuse one actor's pins.)
  const ids=new Set([book,await readFile(join(output,'document.pdf')),await readFile(join(hiddenOutput,'document.pdf'))].map(pdfId));
  assert.equal(ids.size,3,'each pinned scope and variant has its own /ID');
  if(process.env.PAPER_POPPLER==='1'){
    const local=join(run,'local-sides.pdf');
    headings.fields.forEach((f,i)=>sidesPdf.write(glyphHex(['01 JAN 2026 16:05','04 MAR 2026 10:45','06 MAY 2026 00:08'][i]),f.offset,68,'ascii'));
    await writeFile(local,sidesPdf);
    const all=execFileSync('pdftotext',['-layout',local,'-'],{encoding:'utf8',maxBuffer:32*1024*1024});
    for(const heading of ['01 JAN 2026 16:05 CP_ALPHA','04 MAR 2026 10:45 PL_BETA — LOBBY','RECORDING TIME UNKNOWN KOTH_[U+1F600]','06 MAY 2026 00:08 CP_DELTA'])
      assert.ok(all.includes(heading),heading);
    assert.doesNotMatch(all,/02 JAN 2026|18:45|07:08/);
    assert.match(execFileSync('pdfinfo',[local],{encoding:'utf8'}),new RegExp('Pages:\\s+'+sidesReceipt.totalPages+'\\b'));
  }
  if(process.env.PAPER_POPPLER==='1'){
    const local=join(run,'local-demo.pdf');
    book.write(encode('31 DEC 2025 16:05'),field.offset,68,'ascii');
    await writeFile(local,book);
    const first=execFileSync('pdftotext',['-f','1','-l','1','-layout',local,'-'],{encoding:'utf8'});
    assert.match(first,/31 DEC 2025 16:05/);assert.match(first,/STARRING/);
    assert.doesNotMatch(first,/01 JAN 2026/);
    assert.match(execFileSync('pdfinfo',[local],{encoding:'utf8'}),new RegExp('Pages:\\s+'+demoReceipt.totalPages+'\\b'));
  }
  if (process.env.PAPER_POPPLER === '1') {
    const reference = join(run, 'reference.pdf');
    await writeFile(reference, Buffer.from(await (await screenplayLayoutPdf(oracle, font, true, signal)).arrayBuffer()));
    if (process.env.PAPER_VISUAL_ROOT) {
      await mkdir(process.env.PAPER_VISUAL_ROOT, { recursive: true, mode: 0o700 });
      for (const [name, pdf] of [['streamed', join(output, 'document.pdf')], ['reference', reference]])
        execFileSync('pdftoppm', ['-f', '1', '-l', '1', '-scale-to', '1200', '-png', '-singlefile', pdf,
          join(process.env.PAPER_VISUAL_ROOT, name)]);
    }
    const text = path => execFileSync('pdftotext', ['-layout', path, '-'], { maxBuffer: 32 * 1024 * 1024 }).toString().replace(/\s+/g, ' ').trim();
    assert.equal(text(join(output, 'document.pdf')), text(reference));
    const info = execFileSync('pdfinfo', [join(output, 'document.pdf')]).toString();
    assert.match(info, new RegExp(`Pages:\\s+${oracle.pages.length}\\b`));
    // First-page positioned words are a direct coordinate parity oracle.
    const bbox = path => execFileSync('pdftotext', ['-f', '1', '-l', '1', '-bbox', path, '-']).toString();
    const words = xml => [...xml.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)];
    const actual = words(bbox(join(output, 'document.pdf'))), expected = words(bbox(reference));
    assert.equal(actual.length, expected.length);
    for (let i = 0; i < actual.length; i++) {
      assert.equal(actual[i][5], expected[i][5]);
      for (let p = 1; p <= 4; p++) assert.ok(Math.abs(+actual[i][p] - +expected[i][p]) < 0.025,
        `word ${i} coordinate ${p}: ${actual[i][p]} vs ${expected[i][p]}`);
    }
  }
  console.log(JSON.stringify({ ok: true, ...receipt, poppler: process.env.PAPER_POPPLER === '1' }));
} finally { await rm(run, { recursive: true, force: true }); }
