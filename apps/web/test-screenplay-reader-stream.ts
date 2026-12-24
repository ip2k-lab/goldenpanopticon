import assert from 'node:assert/strict';
import { readerEntryKey } from './src/screenplay-reader-stream.ts';
import type { ScreenplayEntry, ScreenplayPage } from './src/screenplay-state.ts';
const source = { token: 'signed-synthetic', snapshot: '42', showEvents: false };
const entry = (id: string) => ({ type: 'voice' as const, line: { clip_id: id, demo_id: 'synthetic', speaker_name: 'Synthetic',
  steam_id: null, transcript: id, recorded_at: null, round_time_ms: null, source_ordinal: 0, audio_url: '', words: [] } });
const page = (ids: string[], next: string | null = null): ScreenplayPage => ({ ...source, expires: '', scope: { demoId: 'synthetic' },
  lines: [], entries: ids.map(entry), previous: null, next });
assert.equal(readerEntryKey(entry('cursor')), 'voice:synthetic:cursor');
assert.equal(readerEntryKey({ type: 'event', event: { demo_id: 'synthetic', event_id: 'cursor', kind: 'x', demo_time_ms: 0 } }), 'event:synthetic:cursor');
const signal = () => new AbortController().signal;
const { readExportPage, TransientScreenplayError } = await import('./src/screenplay-export.ts');
for (const status of [408, 429, 500, 502, 503, 504]) {
  await assert.rejects(readExportPage(source, '', signal(), 'x', async () => new Response('', {status})), TransientScreenplayError);
}
for (const status of [400, 401, 403, 404, 409, 410]) {
  await assert.rejects(readExportPage(source, '', signal(), 'x', async () => new Response('', {status})), error => error instanceof Error && !(error instanceof TransientScreenplayError));
}
await assert.rejects(readExportPage(source, '', signal(), 'x', async () => { throw new TypeError('network'); }), TransientScreenplayError);
await assert.rejects(readExportPage(source, '', signal(), 'x', async () => ({ok:true, json: async () => { throw new TypeError('body connection lost'); }}) as Response), TransientScreenplayError);
await assert.rejects(readExportPage(source, '', signal(), 'x', async () => new Response('{bad')), error => error instanceof Error && !(error instanceof TransientScreenplayError));
console.log('Playback page transient classification passes.');

// Formatting must be followed by the cheap signed authority check, not a root read.
const { validateScreenplay, ScreenplayAuthorityError } = await import('./src/screenplay-export.ts');
let validations = 0;
await validateScreenplay(source, '', signal(), async input => {
  assert.ok(String(input).startsWith('/api/screenplay/validate?'));
  validations++; return Response.json({ token: source.token, snapshot: source.snapshot });
});
assert.equal(validations, 1);
for (const status of [409, 410]) await assert.rejects(validateScreenplay(source, '', signal(), async () => new Response('', { status })), ScreenplayAuthorityError);
for (const value of [{ token: 'different', snapshot: source.snapshot }, { token: source.token, snapshot: 'different' }])
  await assert.rejects(validateScreenplay(source, '', signal(), async () => Response.json(value)), ScreenplayAuthorityError);

const {collectScreenplay} = await import('./src/screenplay-export.ts');
const batchIds = Array.from({length:739}, (_,i) => String(i));
const collected = await collectScreenplay(source, '', signal(), () => {}, async (input, init) => {
  const url = new URL(String(input), 'https://synthetic.invalid');
  assert.equal(url.pathname, '/api/screenplay/document');
  assert.equal(init?.cache, 'no-store');
  return Response.json({token:source.token, snapshot:source.snapshot, showEvents:source.showEvents,
    expires:'2099-01-01', scope:{steamId:'synthetic',sides:true}, total_entries:batchIds.length, entries:batchIds.map(entry)});
});
assert.deepEqual(collected.map(readerEntryKey),batchIds.map(id=>readerEntryKey(entry(id))));
const fallbackCalls: URL[] = [];
await readExportPage(source,'',signal(),'opaque-cursor',async(input)=>{
 const url=new URL(String(input),'https://synthetic.invalid');fallbackCalls.push(url);
 return fallbackCalls.length===1?new Response('',{status:413}):Response.json(page(['retry']));
});
assert.deepEqual(fallbackCalls.map(url=>url.searchParams.get('limit')),['250','100']);
assert.ok(fallbackCalls.every(url=>url.searchParams.get('token')===source.token && url.searchParams.get('cursor')==='opaque-cursor' && url.searchParams.get('showEvents')==='0'));
let tooLargeReads=0;
await assert.rejects(readExportPage(source,'',signal(),undefined,async()=>{tooLargeReads++;return new Response('',{status:413})}));
assert.equal(tooLargeReads,2,'size fallback is bounded to one same-scope retry');
const sizeAbort=new AbortController(); let sizeAbortReads=0;
await assert.rejects(readExportPage(source,'',sizeAbort.signal,undefined,async()=>{sizeAbortReads++;sizeAbort.abort();return new Response('',{status:413})}),{name:'AbortError'});
assert.equal(sizeAbortReads,1);
for(const status of [400,403,409,410,503]) {
 let reads=0;
 await assert.rejects(readExportPage(source,'',signal(),undefined,async()=>{reads++;return new Response('',{status})}));
 assert.equal(reads,1,`HTTP${status} must not trigger size fallback`);
}
console.log('Signed document collection:739-entry parity, opening100, exact-scope413 retry, authority failures and cancellation pass.');

for (const change of [{token:'different'}, {snapshot:'different'}]) {
  await assert.rejects(readExportPage(source,'',signal(),'next',async()=>Response.json({...page(['stale']),...change})),ScreenplayAuthorityError);
}
console.log('Token/snapshot binding mismatches are authoritative failures for direct playback and final validation.');

const {streamScreenplayDocument} = await import('./src/screenplay-reader-stream.ts');
const initialDocumentPage = {...page(['first'], 'next'), expires:'2099-01-01'};
const documentUpdates: {ids:string[]; complete:boolean}[] = [];
let documentReads = 0, documentRetries = 0, registered: ScreenplayPage | undefined;
await streamScreenplayDocument(source, '', signal(), initialDocumentPage,
  (entries, complete) => documentUpdates.push({ids:entries.map(e=>e.type==='voice'?e.line.clip_id:'other'), complete}),
  async () => {
    documentReads++;
    if (documentReads === 1) return new Response('', {status:503});
    return Response.json({...source, expires:initialDocumentPage.expires, scope:initialDocumentPage.scope,
      total_entries:2, entries:[entry('first'),entry('second')]});
  }, p => { registered = p; }, undefined, async () => {documentRetries++;});
assert.deepEqual(documentUpdates, [{ids:['first'],complete:false},{ids:['first','second'],complete:true}]);
assert.equal(documentRetries, 1);
assert.equal(registered?.next, null);
assert.equal(registered?.entries?.length, 2);
await assert.rejects(streamScreenplayDocument(source, '', signal(), initialDocumentPage, () => {},
  async () => new Response('', {status:409})));
await assert.rejects(streamScreenplayDocument(source, '', signal(), initialDocumentPage, () => {},
  async () => Response.json({...source, expires:'2098-01-01', scope:initialDocumentPage.scope, total_entries:0, entries:[]})));
console.log('One-document reader: readable initial page, transient retry, full playback registration, authority and lifetime checks pass.');
