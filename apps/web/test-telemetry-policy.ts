import assert from 'node:assert/strict';
import { operation, pageGroup, publicDsn, browserTunnel, propagationTargets, safeError, safeSpan, deferredSafeError } from './src/telemetry-policy.ts';
const marker = 'SECRET_STEAM_HANDLE';
const release = 'a'.repeat(40);
assert.equal(pageGroup('#sessions?token=' + marker), 'Sessions');
assert.equal(operation('/api/sessions'), 'List sessions');
assert.equal(pageGroup('#speaker/' + marker), 'Speaker');
assert.equal(pageGroup('#transcript?token=' + marker), 'Transcript');
for (const hash of ['#mememelder', '#remix', '#remix?token=' + marker]) assert.equal(pageGroup(hash), 'Mememelder');
assert.equal(operation('/api/mememelder/speakers'), 'Find remix speakers');
assert.equal(operation('/api/mememelder/vocabulary'), 'Look up remix words');
assert.equal(operation('/api/mememelder/speakers/' + marker), undefined);
assert.equal(pageGroup('#unknown/' + marker), 'Archive');
assert.equal(operation('/api/clips/' + marker + '/audio'), 'Load recording');
assert.equal(operation('/api/speakers/' + marker + '/avatar'), undefined);
const dsn = 'https://' + 'a'.repeat(32) + '@o123.ingest.us.sentry.io/123';
assert.ok(publicDsn(dsn));
for (const bad of [undefined, '', dsn.replace('https:', 'http:'), dsn.replace('@', ':secret@'), dsn + '?secret=1', dsn + '\n']) assert.ok(!publicDsn(bad));
const event = safeError({
  type: undefined, message: marker, request: {url: marker}, user: { username: marker }, breadcrumbs: [{message: marker}],
  contexts: {vue:{props:marker}}, exception: { values: [{type:'TypeError', value: marker, stacktrace:{frames:[
    {filename:'https://example.test/assets/index-Ab123456.js?q='+marker,function:marker,lineno:6,colno:12},
    {filename:'https://other.invalid/'+marker}, {filename:'/api/clips/'+marker+'/audio'},
  ]}}]},
}, 'Archive', release, 'https://example.test', new Set(['/assets/index-Ab123456.js']));
assert.ok(!JSON.stringify(event).includes(marker));
assert.deepEqual(event.exception.values[0].stacktrace.frames, [{filename:'/assets/index-Ab123456.js',lineno:6,colno:12,in_app:true}]);
const span = safeSpan({name:marker, trace_id:'aa', span_id:'bb', start_timestamp:1,end_timestamp:2,is_segment:false, status:'ok',
  attributes:{'sentry.op':'ui.webvital.lcp','browser.web_vital.lcp.value':245,'browser.web_vital.lcp.url':marker,'sentry.segment.name':marker},
  links:[{attributes:{token:marker}}]}, 'Transcript', release);
assert.ok(!JSON.stringify(span).includes(marker));
assert.equal(span.attributes['browser.web_vital.lcp.value'],245);
console.log('Sentry fixed route groups, public DSN validation, error frames and web vital allowlists passed');

const debugId = 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e';
const lazy = '/assets/SpeakerProfile-Abc123.js';
const debugEvent = safeError({ type: undefined, exception: { values: [{ stacktrace: { frames: [
  {filename: 'https://example.test' + lazy, lineno: 10, colno: 20},
  {filename: 'https://example.test/assets/' + marker + '-123.js'},
] } }] }, debug_meta: { images: [
  {type:'sourcemap',code_file:'https://example.test' + lazy,debug_id:debugId},
  {type:'sourcemap',code_file:'https://evil.test' + lazy,debug_id:debugId},
  {type:'sourcemap',code_file:'https://example.test' + lazy,debug_id:marker},
] } }, 'Speaker', release, 'https://example.test', new Set([lazy]));
assert.equal(debugEvent.debug_meta?.images?.length, 1);
assert.equal(debugEvent.debug_meta?.images?.[0]?.code_file, lazy);
assert.ok(!JSON.stringify(debugEvent).includes(marker));
const targets = propagationTargets('https://example.test');
for (const url of ['https://example.test/api/search?q=' + marker, '/api/mememelder/occurrences?word=' + marker]) assert.ok(targets.some(pattern => pattern.test(url)));
for (const url of ['https://evil.test/api/search', 'https://example.test.evil.test/api/search', '/api/unknown', '//evil.test/api/search', 'https://example.test/api/speakers/foo/avatar']) assert.ok(!targets.some(pattern => pattern.test(url)));

for (const [path, label] of [
  ['/api/screenplay/credits', 'Load transcript credits'], ['/api/screenplay/validate', 'Validate transcript'],
  ['/api/search/suggest', 'Suggest search'], ['/api/mememelder/complete', 'Look up remix words'], ['/api/cloud', 'Browse word cloud'],
]) {
  assert.equal(operation(path), label);
  assert.ok(targets.some(pattern => pattern.test('https://example.test' + path + '?token=' + marker)));
  assert.ok(!targets.some(pattern => pattern.test('https://evil.test' + path)));
}
const chain = safeError({type:undefined, exception:{values:[
  {type:'TypeError',value:marker,stacktrace:{frames:[{filename:lazy,lineno:2,colno:4}]},mechanism:{type:marker,handled:false,source:'cause',exception_id:1,parent_id:0,data:{secret:marker}}},
  {type:'Error',value:marker,stacktrace:{frames:[{filename:'/assets/index-Ab123456.js',lineno:6,colno:12}]}}
]},debug_meta:{images:[{type:'sourcemap',code_file:lazy,debug_id:debugId},{type:'sourcemap',code_file:'/assets/index-Ab123456.js',debug_id:debugId}]}},'Speaker',release,'https://example.test',new Set([lazy,'/assets/index-Ab123456.js']));
assert.equal(chain.exception.values.length,2);
assert.equal(chain.debug_meta.images.length,2);
assert.equal(chain.exception.values[0].mechanism.parent_id,0);
assert.ok(!JSON.stringify(chain).includes(marker));

assert.equal(browserTunnel('/telemetry/envelope'), '/telemetry/envelope');
for (const value of [undefined, '', '//outside.test', 'https://outside.test', '/telemetry?key=secret', '/a/../b', '/%2Foutside', '/a\\b']) assert.equal(browserTunnel(value), undefined);

// Native browser failures keep a fixed, data-free name instead of all collapsing to "Error".
const origin = 'https://example.test', app = '/assets/index-Ab123456.js';
const one = (exception: object, assets = new Set([app])) => safeError({ type: undefined, exception: { values: [exception] } }, 'Sessions', release, origin, assets);
for (const name of ['AbortError', 'TimeoutError', 'NotAllowedError', 'UnhandledRejection'])
  assert.equal(one({ type: name, value: marker }).exception.values[0].type, name);
assert.equal(one({ type: marker, value: marker }).exception.values[0].type, 'Error');
// The SDK's own capture mechanism names say where an error came from; anything else stays generic.
for (const type of ['auto.browser.global_handlers.onerror', 'auto.browser.global_handlers.onunhandledrejection', 'auto.function.vue.error_handler', 'chained'])
  assert.equal(one({ type: 'Error', mechanism: { type, handled: false } }).exception.values[0].mechanism?.type, type);
assert.equal(one({ type: 'Error', mechanism: { type: marker, handled: false } }).exception.values[0].mechanism?.type, 'generic');
// A fixed tag says whether the dropped frames were ours, from a different deploy, from elsewhere, or absent.
const frames = (...filename: string[]) => ({ type: 'Error', value: marker, stacktrace: { frames: filename.map(f => ({ filename: f, lineno: 1, colno: 2 })) } });
assert.equal(one(frames(origin + app + '?q=' + marker)).tags?.['error.frames'], 'app');
assert.equal(one(frames(origin + '/assets/index-Old12345.js')).tags?.['error.frames'], 'stale');
for (const filename of ['https://evil.test/' + marker + '.js', 'chrome-extension://' + marker + '/x.js', '<anonymous>', origin + '/#sessions?token=' + marker])
  assert.equal(one(frames(filename)).tags?.['error.frames'], 'other');
// With no inventory (failed, timed out or another release's) our origin's asset frames are not called stale.
assert.equal(one(frames(origin + app), new Set()).tags?.['error.frames'], 'unknown');
assert.equal(one(frames(origin + '/assets/index-Old12345.js'), new Set()).tags?.['error.frames'], 'unknown');
assert.equal(one(frames('https://evil.test/' + marker + '.js'), new Set()).tags?.['error.frames'], 'other');
assert.equal(one({ type: 'AbortError', value: marker }, new Set()).tags?.['error.frames'], 'none');
assert.equal(one({ type: 'AbortError', value: marker }).tags?.['error.frames'], 'none');
assert.equal(safeError({ type: undefined }, 'Sessions', release, origin).tags?.['error.frames'], 'none');
for (const filename of [origin + '/assets/index-Old12345.js', 'https://evil.test/' + marker + '.js']) assert.ok(!JSON.stringify(one(frames(filename))).includes(marker));

// An error captured before the asset inventory arrives still keeps its compiled frames, and the
// page group is the one at capture time, not after the wait.
let deliver: (assets: ReadonlySet<string>) => void = () => {};
let hash = '#sessions?token=' + marker;
const filter = deferredSafeError(new Promise(resolve => { deliver = resolve; }), () => pageGroup(hash), release, origin);
const pending = filter({ type: undefined, exception: { values: [frames(origin + app)] } });
hash = '#players';
deliver(new Set([app]));
const late = await pending;
assert.equal(late.transaction, 'Sessions');
assert.deepEqual(late.exception?.values?.[0]?.stacktrace?.frames, [{ filename: app, lineno: 1, colno: 2, in_app: true }]);
assert.equal(late.tags?.['error.frames'], 'app');
assert.ok(!JSON.stringify(late).includes(marker));
// An inventory that fails to load gives an empty set: the release's own frames are `unknown`, never `stale`.
const failed = await deferredSafeError(Promise.reject(new Error(marker)), () => 'Sessions', release, origin)(
  { type: undefined, exception: { values: [frames(origin + app)] } });
assert.equal(failed.tags?.['error.frames'], 'unknown');
assert.equal(failed.exception?.values?.[0]?.stacktrace, undefined);
assert.ok(!JSON.stringify(failed).includes(marker));
console.log('Sentry native error names, capture mechanisms, frame provenance and inventory wait passed');
