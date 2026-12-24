// T3: errors thrown before telemetry starts reach the transport, rebuilt by the same policy; replay and feedback stay off.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';

// Synthetic markers only.
const markers = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]', 'SECRET_STEAM_HANDLE'];
const marker = markers.join(' ');
const release = 'a'.repeat(40);
const origin = 'https://example.test';
const target = new EventTarget();
Object.assign(globalThis, { addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target) });
const fire = (type: string, field: 'error' | 'reason', value: unknown) => target.dispatchEvent(Object.assign(new Event(type), { [field]: value }));

const preinit = await import('./src/telemetry-preinit.ts');
// t=0: before any SDK code has loaded.
fire('error', 'error', new TypeError(marker));
fire('unhandledrejection', 'reason', new RangeError(marker));
fire('error', 'error', marker);
fire('unhandledrejection', 'reason', { message: marker });
for (let i = 0; i < 20; i++) fire('error', 'error', new Error(marker + i));
const early = preinit.takePreInitErrors();
assert.equal(early.length, preinit.PRE_INIT_LIMIT, 'only Error objects, bounded');
assert.deepEqual(early.slice(0, 2).map(entry => [entry.error.name, entry.mechanism]), [['TypeError', 'auto.browser.global_handlers.onerror'], ['RangeError', 'auto.browser.global_handlers.onunhandledrejection']]);
fire('error', 'error', new Error(marker));
assert.deepEqual(preinit.takePreInitErrors(), [], 'listeners detach when telemetry takes the buffer');

// Replay through the real SDK into a memory transport, with the production beforeSend.
const Sentry = await import('@sentry/vue');
const { deferredSafeError } = await import('./src/telemetry-policy.ts');
const sent: unknown[] = [];
Sentry.init({ dsn: 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', release, defaultIntegrations: false, sendClientReports: false,
  integrations: [Sentry.linkedErrorsIntegration({ limit: 5 })],
  transport: () => ({ send: async (envelope: unknown) => { sent.push(envelope); return {}; }, flush: async () => true }),
  beforeSend: deferredSafeError(Promise.resolve(new Set<string>()), () => 'Archive', release, origin) });
preinit.replayPreInitErrors(early.slice(0, 2), Sentry.captureException);
await Sentry.flush(2000);
const events = (sent as [unknown, [{ type: string }, Record<string, any>][]][]).flatMap(([, items]) => items)
  .filter(([header]) => header.type === 'event').map(([, event]) => event);
assert.equal(events.length, 2, 'both early errors reached the transport');
assert.ok(!JSON.stringify(sent).includes('SECRET_STEAM_HANDLE') && markers.every(m => !JSON.stringify(sent).includes(m)), 'no marker left the page');
assert.deepEqual(events.map(event => event.exception.values.at(-1).type), ['TypeError', 'RangeError']);
assert.ok(events.every(event => event.exception.values.at(-1).mechanism?.handled === false), 'early errors are reported as unhandled');
assert.deepEqual(events.map(event => event.exception.values.at(-1).mechanism?.type),
  early.slice(0, 2).map(held => held.mechanism), 'early errors keep the global handler that caught them');
await Sentry.close(0);

// Fresh module copies, each listening from its own evaluation, under mocked timers.
mock.timers.enable({ apis: ['setTimeout'] });
try {
  // Nothing takes the buffer: after PRE_INIT_MS it is dropped and listening stops.
  const late = await import('./src/telemetry-preinit.ts?timer');
  fire('error', 'error', new Error(marker));
  mock.timers.tick(preinit.PRE_INIT_MS - 1);
  fire('error', 'error', new Error(marker));
  mock.timers.tick(1);
  fire('error', 'error', new Error(marker));
  assert.deepEqual(late.takePreInitErrors(), [], 'the timer drops what was held and stops listening');
  // A startup whose telemetry fails or is disabled forgets what it held (main.ts: enableTelemetry().catch().finally(drop)).
  const failed = await import('./src/telemetry-preinit.ts?settled');
  fire('unhandledrejection', 'reason', new Error(marker));
  await Promise.reject(new Error('telemetry off')).catch(() => {}).finally(failed.dropPreInitErrors);
  fire('error', 'error', new Error(marker));
  assert.deepEqual(failed.takePreInitErrors(), [], 'settling without telemetry drops the buffer and detaches');
  // Taking the buffer cancels the drop timer: a later tick does not touch what telemetry took.
  const taken = await import('./src/telemetry-preinit.ts?taken');
  fire('error', 'error', new Error(marker));
  const held = taken.takePreInitErrors();
  mock.timers.tick(preinit.PRE_INIT_MS);
  assert.equal(held.length, 1);
} finally { mock.timers.reset(); }

// Wiring: the buffer loads before anything else, is taken before init, and replay and feedback are never configured (D7).
const main = readFileSync(new URL('./src/main.ts', import.meta.url), 'utf8');
assert.match(main.split('\n').find(line => line.startsWith('import ')) ?? '', /from '\.\/telemetry-preinit'/);
assert.match(main, /enableTelemetry\(\)\.catch\(\(\) => \{\}\)\.finally\(dropPreInitErrors\)/);
const telemetry = readFileSync(new URL('./src/telemetry.ts', import.meta.url), 'utf8');
assert.ok(telemetry.indexOf('takePreInitErrors()') < telemetry.indexOf('init({'), 'the buffer is taken before init installs global handlers');
for (const forbidden of ['replayIntegration', 'replayCanvasIntegration', 'feedbackIntegration', 'feedbackAsyncIntegration', 'replaysSessionSampleRate', 'replaysOnErrorSampleRate'])
  assert.ok(!telemetry.includes(forbidden) && !main.includes(forbidden), forbidden + ' must stay off');
console.log('Sentry pre-init error capture: bounded Error-only buffer, real SDK replay through safeError, replay and feedback off');
