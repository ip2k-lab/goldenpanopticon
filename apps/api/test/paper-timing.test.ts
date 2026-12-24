import assert from 'node:assert/strict';
import test from 'node:test';
import * as Sentry from '@sentry/node';
import { paperPhase, paperRequest } from '../src/paper-timing.js';
import { ServingAuthority, type AuthorityObservation } from '../src/serving-authority.js';
import { safeServerSpan } from '../src/telemetry-policy.js';

test('sampled paper phases retain shared-read/wait attribution and delay without private values', async () => {
  const envelopes: unknown[] = [];
  Sentry.init({ dsn: 'https://' + 'a'.repeat(32) + '@example.invalid/1',
    defaultIntegrations: false, tracesSampleRate: 1,
    beforeSendSpan: span => safeServerSpan(span, 'c'.repeat(40)),
    transport: () => ({ send: async envelope => { envelopes.push(envelope); return {}; }, flush: async () => true }),
  });
  let reads = 0, finish!: (value: AuthorityObservation) => void;
  const authority = new ServingAuthority(() => { reads++; return new Promise(resolve => { finish = resolve; }); });
  const marker = 'PRIVATE_PATH_ID_BODY';
  try {
    await Sentry.startSpan({ name: 'synthetic-request', op: 'http.server' }, () => paperRequest(async () => {
      const leader = authority.current();
      const waiter = authority.current();
      assert.equal(reads, 1);
      await new Promise(resolve => setTimeout(resolve, 30));
      // A controlled main-thread stall must be distinguishable from the shared DB wait.
      const until = performance.now() + 70;
      while (performance.now() < until) { /* synthetic CPU work */ }
      await new Promise(resolve => setTimeout(resolve, 30));
      finish({ visibility: marker, databaseNow: 1000, freshUntil: 61000 });
      assert.equal(await leader, await waiter);
      assert.equal(await paperPhase('paper.manifest', async () => 7), 7);
      await assert.rejects(paperPhase('paper.page', async () => { throw new Error(marker); }), /PRIVATE_PATH/);
    }));
    await Sentry.flush(2000);
    const wire = JSON.stringify(envelopes);
    assert.ok(!wire.includes(marker));
    for (const name of ['paper.request', 'paper.manifest', 'paper.page', 'serving.authority.read', 'serving.authority.wait'])
      assert.ok(wire.includes(name), name + ' missing from actual SDK transport');
    const values: any[] = [];
    const visit = (value: any) => { if (value && typeof value === 'object') { if (value.name === 'paper.request' || value.description === 'paper.request') values.push(value); for (const child of Object.values(value)) visit(child); } };
    visit(envelopes);
    assert.ok(values.some(span => (span.attributes?.['paper.event_loop_delay_max_ms']?.value ?? span.attributes?.['paper.event_loop_delay_max_ms'] ?? span.data?.['paper.event_loop_delay_max_ms']) >= 40), 'controlled stall was not observed');
  } finally { await Sentry.close(2000); }
});
