import assert from 'node:assert/strict';
import { readScreenplayPaper, ScreenplayPaperReader, type ScreenplayPaperPage } from './src/screenplay-reader-stream.ts';
import { ScreenplayAuthorityError } from './src/screenplay-export.ts';
const source = { token: 'synthetic-token', snapshot: '42', showEvents: true };
const signal = () => new AbortController().signal;
function paper(number: number, index = 237000 + number): ScreenplayPaperPage {
  return { ...source, expires: '2099-01-01T00:00:00Z', scope: { steamId: 'synthetic', sides: true },
    publicationId: 'synthetic-publication', policyRevision: 'synthetic-policy', totalPages: 15000, totalEntries: 300000, contents: [],
    page: { number, elements: [{ kind: 'text', text: 'Spoken line', x: 180, y: 72, fontSize: 12, align: 'left', baseline: 'alphabetic', entryIndex: index, part: 'body', words: [] }] },
    entries: [{ index, entry: { type: 'voice', line: { clip_id: 'synthetic-' + index, demo_id: 'synthetic', speaker_name: 'Synthetic', steam_id: null,
      transcript: 'Spoken line', recorded_at: null, round_time_ms: null, source_ordinal: index, audio_url: '/synthetic.wav', words: [] } } }] };
}
const requests: URL[] = [];
const fetcher: typeof fetch = async (input, init) => {
  const url = new URL(String(input), 'https://synthetic.invalid'); requests.push(url);
  assert.equal(url.pathname, '/api/screenplay/paper');
  assert.equal(url.searchParams.get('token'), source.token);
  assert.equal(url.searchParams.get('variant'), 'expanded');
  assert.ok(!url.searchParams.has('limit'));
  assert.ok(init?.signal);
  const number = url.searchParams.get('page') === 'last' ? 15000 : Number(url.searchParams.get('page') || 7);
  return Response.json(paper(number));
};
const reader = new ScreenplayPaperReader(source, '', fetcher);
assert.equal((await reader.load({ page: 1 }, signal()))?.page.number, 1);
assert.equal((await reader.load({ page: 'last' }, signal()))?.page.number, 15000);
assert.equal((await reader.load({ page: 9123 }, signal()))?.page.number, 9123);
assert.equal((await reader.load({ clipId: 'synthetic-237007' }, signal()))?.entries[0].index, 237007);
assert.equal((await reader.load({ entryIndex: 237007 }, signal()))?.entries.length, 1);
assert.equal(requests.length, 5, 'first, last, jump and lookups each issue exactly one request');
assert.equal(requests[3].searchParams.get('clip_id'), 'synthetic-237007');
assert.equal(requests[4].searchParams.get('entry_index'), '237007');
let release!: () => void;
const older = new Promise<void>(resolve => release = resolve);
let calls = 0, cancelled = false;
const racing = new ScreenplayPaperReader(source, '', async (_input, init) => {
  const id = ++calls;
  if (id === 1) { init?.signal?.addEventListener('abort', () => cancelled = true); await older; }
  return Response.json(paper(id));
});
const slow = racing.load({ page: 1 }, signal());
assert.equal((await racing.load({ page: 2 }, signal()))?.page.number, 2);
release(); assert.equal(await slow, undefined); assert.ok(cancelled);
for (const status of [403, 409, 410]) await assert.rejects(readScreenplayPaper(source, '', signal(), { page: 1 }, async () => new Response('', { status })), ScreenplayAuthorityError);
for (const patch of [{ token: 'other' }, { snapshot: 'other' }, { expires: '2000-01-01' }, { totalPages: 0 }])
  await assert.rejects(readScreenplayPaper(source, '', signal(), { page: 1 }, async () => Response.json({ ...paper(1), ...patch })), ScreenplayAuthorityError);
await assert.rejects(readScreenplayPaper(source, '', signal(), { page: 1 }, async () => Response.json({ ...paper(1), entries: [] })), /Missing physical page source/);
let changed = false;
const publication = new ScreenplayPaperReader(source, '', async () => Response.json({ ...paper(1), publicationId: changed ? 'replacement' : 'initial' }));
await publication.load({ page: 1 }, signal()); changed = true;
await assert.rejects(publication.load({ page: 1 }, signal()), ScreenplayAuthorityError);
console.log('Bounded paper: true Last/jump beyond 100k entries, one request per turn, clip/index lookup, stale cancellation and authority checks pass.');

const cover = {...paper(1),entries:[],page:{number:1,elements:[]},adjacent:{page:paper(2).page,entries:paper(2).entries}};
const initial = await readScreenplayPaper({...source,adjacent:true},'',signal(),{page:1},async input=>{
  assert.equal(new URL(String(input),'https://synthetic.invalid').searchParams.get('adjacent'),'1');return Response.json(cover);
});
let validations=0,turns=0;
const opening=new ScreenplayPaperReader(source,'',async input=>{
  const url=new URL(String(input),'https://synthetic.invalid');
  if(url.pathname.endsWith('/validate')){validations++;assert.equal(url.searchParams.get('publicationId'),cover.publicationId);return Response.json({...source,publicationId:cover.publicationId});}
  turns++;return Response.json(paper(2));
},initial);
assert.equal(initial.page.number,1,'candidate never changes visible cover');
assert.equal((await opening.load({page:2},signal()))?.page.number,2);assert.equal(validations,1);assert.equal(turns,0,'adjacent turn revalidates without hydration');
await opening.load({page:2},signal());assert.equal(turns,1,'candidate is single-use');
for(const status of [403,409,410]){
 const revoked=new ScreenplayPaperReader(source,'',async()=>new Response('',{status}),initial);
 await assert.rejects(revoked.load({page:2},signal()),ScreenplayAuthorityError);
}
const switched=new ScreenplayPaperReader(source,'',async()=>Response.json({...source,publicationId:'replacement'}),initial);
await assert.rejects(switched.load({page:2},signal()),ScreenplayAuthorityError);
let unblock!:()=>void;
const heldValidation=new Promise<void>(resolve=>unblock=resolve);
const cancelledOpening=new ScreenplayPaperReader(source,'',async()=>{await heldValidation;return Response.json({...source,publicationId:cover.publicationId});},initial);
const cancelledTurn=cancelledOpening.load({page:2},signal());cancelledOpening.cancel();unblock();assert.equal(await cancelledTurn,undefined,'stale validation never publishes a candidate');
for(const adjacent of [{page:paper(3).page,entries:paper(3).entries},{page:paper(2).page,entries:[]},{page:paper(2).page,entries:paper(2).entries,extra:'x'.repeat(256*1024)}])
 await assert.rejects(readScreenplayPaper(source,'',signal(),{page:1},async()=>Response.json({...cover,adjacent})));
console.log('Opening cover/candidate: bounded validation, single-use Next, revoked policy/publication and cancellation pass.');

// Contents: requested once, validated against the book, carried on every turn.
const stops = [{kind:'map',label:'cp_alpha',recordedAt:'2026-01-02T00:05:00Z',pageNumber:2,entryIndex:237002},
  {kind:'round',label:'Round 1 begins',pageNumber:2,entryIndex:237003},{kind:'capture',label:'BLU captures Point A',pageNumber:40,entryIndex:237900},
  {kind:'map',label:'MAP UNKNOWN',recordedAt:null,pageNumber:9000,entryIndex:290000}] as NonNullable<ScreenplayPaperPage['contents']>;
const withContents = (number: number) => ({ ...paper(number), contents: stops });
const asked: (string | null)[] = [];
const listed = await readScreenplayPaper({...source, contents: true}, '', signal(), {page: 1}, async input => {
  asked.push(new URL(String(input), 'https://synthetic.invalid').searchParams.get('contents')); return Response.json(withContents(1));
});
assert.deepEqual(asked, ['1']); assert.deepEqual(listed.contents, stops);
const bareOf = (number: number) => { const { contents: _omitted, ...rest } = paper(number); return rest; }, bare = bareOf(1);
await assert.rejects(readScreenplayPaper({...source, contents: true}, '', signal(), {page: 1}, async () => Response.json(bare)), /Invalid screenplay contents/,
  'a requested contents list is required');
for (const bad of [[{...stops[0], kind: 'chapter'}], [{...stops[0], pageNumber: 15001}], [{...stops[0], pageNumber: 0}], [stops[2], stops[0]],
  [{...stops[1], recordedAt: '2026-01-02T00:05:00Z'}], [{...stops[0], recordedAt: 'yesterday'}], [{...stops[0], recordedAt: undefined}],
  [{...stops[0], label: ''}], [{...stops[0], label: 'x'.repeat(513)}], [{...stops[0], entryIndex: 300000}], [{...stops[0], entryIndex: -1}]])
  await assert.rejects(readScreenplayPaper({...source, contents: true}, '', signal(), {page: 1}, async () => Response.json({...paper(1), contents: bad})),
    /Invalid screenplay contents/, JSON.stringify(bad));
const seeded = new ScreenplayPaperReader(source, '', async input => {
  assert.equal(new URL(String(input), 'https://synthetic.invalid').searchParams.get('contents'), null, 'initial contents are never fetched again');
  return Response.json(bareOf(Number(new URL(String(input), 'https://synthetic.invalid').searchParams.get('page'))));
}, withContents(1));
assert.deepEqual((await seeded.load({page: 40}, signal()))?.contents, stops, 'every turn carries the book contents');
const fetched: (string | null)[] = [];
const unseeded = new ScreenplayPaperReader(source, '', async input => {
  const url = new URL(String(input), 'https://synthetic.invalid'); fetched.push(url.searchParams.get('contents'));
  return Response.json(url.searchParams.get('contents') ? withContents(Number(url.searchParams.get('page'))) : bareOf(Number(url.searchParams.get('page'))));
});
assert.deepEqual((await unseeded.load({page: 3}, signal()))?.contents, stops);
assert.deepEqual((await unseeded.load({page: 4}, signal()))?.contents, stops);
assert.deepEqual(fetched, ['1', null], 'a reader without contents asks once');
console.log('Contents: opt-in query, required when asked, bounded validation and one fetch per reader pass.');
