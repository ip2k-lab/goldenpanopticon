import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { mapContext } from '../src/screenplay-map-context.js';
import { PgScreenplayCatalog, type GameplayEvent } from '../src/screenplay-catalog.js';
import { publicEvent, registerScreenplayRoutes } from '../src/screenplay.js';
import { HttpError } from '../src/catalog.js';

const source = {
  snapshot_id: '12', demo_id: 'synthetic-demo', event_id: 'synthetic-event',
  method_revision: 'bsp-world-rays-v1', context_status: 'estimated', context_generation: '2', gameplay_generation: '1',
  bsp_sha256: 'a'.repeat(64), map_hash_hex: 'b'.repeat(32), map_hash_algorithm: 'source_lumps_1_63_md5_empirical',
  entity_lump_sha256: 'c'.repeat(64), entity_lump_authenticated: false, bsp_version: 20, map_revision: 1,
  environment_value: 'EXT', environment_basis: 'actor_bsp_geometry', environment_confidence: 0.85,
  landmark_kind: 'control_point', landmark_index: 0, landmark_basis: 'actor_bsp_landmark',
  landmark_distance_units: 120, landmark_confidence: 0.55, landmark_line_of_sight: true,
  evidence_rule: 'direct_overhead_sky', sky_rays: 9, blocked_rays: 0, missing_rays: 0,
  floor_distance_units: 48, trace_scope: 'static_world_brushes',
};
const event = { event_id: source.event_id, demo_id: source.demo_id, kind: 'player_spawn',
  source_ordinal: 0, demo_time_ms: 1000, environment_value: null, environment_basis: null,
  environment_confidence: null } as GameplayEvent;
const key = { session: '2026-01-01', demo: event.demo_id, time: 1000, ordinal: 0, type: 'event', id: event.event_id };

test('009 public context normalizes numbers, preserves exact generations and never forwards arbitrary fields', () => {
  const context = mapContext({ ...source, landmark_index: '0', environment_confidence: '0.85', context_generation: '9007199254740993', private_path: '/private', printname: 'untrusted label' });
  assert.ok(context);
  assert.equal(context.context_generation, '9007199254740993');
  assert.equal(context.landmark_index, 0);
  assert.equal(context.environment_confidence, 0.85);
  assert.equal(context.entity_lump_authenticated, false);
  assert.ok(!('private_path' in context) && !('printname' in context));
  const response = publicEvent({ ...event, map_context: context }, true);
  assert.equal(response.environment_value, 'EXT');
  assert.equal(response.map_context?.landmark_index, 0);
  assert.equal(response.map_context?.context_status, 'estimated');
  const revoked = publicEvent({ ...event, map_context: context }, false);
  assert.equal(revoked.map_context, null);
  assert.equal(revoked.environment_value, null);
});

test('unknown methods, nonfinite evidence, partial/unbounded landmarks and false provenance abstain', () => {
  for (const delta of [
    { method_revision: 'future-v2' }, { context_status: 'observed' }, { entity_lump_authenticated: true },
    { environment_value: 'OUTSIDE' }, { environment_confidence: NaN }, { environment_confidence: Infinity },
    { environment_confidence: true }, { map_revision: '' }, { bsp_version: 21 }, { bsp_sha256: 'not-a-hash' },
    { context_generation: '0' }, { context_generation: '9223372036854775808' }, { gameplay_generation: 9007199254740992 },
    { landmark_index: 8 }, { landmark_index: null }, { landmark_distance_units: 385 }, { landmark_confidence: 0.56 },
    { landmark_line_of_sight: false }, { landmark_kind: 'authored_label' }, { sky_rays: 8 },
    { trace_scope: 'camera' }, { environment_basis: 'map_name_guess' }, { evidence_rule: 'unknown' },
  ]) assert.equal(mapContext({ ...source, ...delta }), null, JSON.stringify(delta));
  const unknownLandmark = mapContext({ ...source, landmark_kind: null, landmark_index: null, landmark_basis: null,
    landmark_distance_units: null, landmark_confidence: null, landmark_line_of_sight: null });
  assert.ok(unknownLandmark);
  assert.equal(unknownLandmark.landmark_index, null);
});

function database({ available = true, failure = '', rows = [source] }: { available?: boolean; failure?: string; rows?: Record<string, unknown>[] } = {}) {
  const calls: { sql: string; values?: unknown[] }[] = [];
  const pool = { query: async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values });
    if (sql.includes('has_table_privilege')) return { rows: [{ present: sql.includes('gameplay_map_context') ? available : true }] };
    if (/^WITH (?:sessions|selected_voice)/.test(sql)) return { rows: [key] };
    if (sql.includes('LEFT JOIN serve.gameplay_map_context')) {
      if (failure) throw Object.assign(new Error('synthetic database error'), { code: failure });
      return { rows };
    }
    return { rows: [structuredClone(event)] };
  } };
  return { calls, catalog: new PgScreenplayCatalog(pool as any,pool.query) };
}

test('screenplay and actor sides batch009 by exact snapshot/demo/event; no private fallback', async () => {
  const { calls, catalog } = database({ rows: [
    { ...source, snapshot_id: '11' }, { ...source, demo_id: 'other-demo' }, source,
  ] });
  const entries = await catalog.entries('12', { steamId: '76561198000000000', sides: true }, undefined, false, 100);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'event');
  if (entries[0].type === 'event') assert.equal(entries[0].event.map_context?.landmark_index, 0);
  const join = calls.find((c) => c.sql.includes('LEFT JOIN serve.gameplay_map_context'))!;
  assert.match(join.sql, /m.snapshot_id=e.snapshot_id AND m.demo_id=e.demo_id AND m.event_id=e.event_id/);
  assert.match(join.sql, /unnest\(\$2::text\[\],\$3::text\[\]\)/);
  assert.deepEqual(join.values, ['12', [event.demo_id], [event.event_id]]);
  assert.ok(calls.every((c) => !c.sql.includes('catalog.')));
  const wrong = database({ rows: [{ ...source, snapshot_id: '11' }, { ...source, demo_id: 'other-demo' }, { ...source, event_id: 'other-event' }] });
  const absent = await wrong.catalog.entries('12', { demoId: event.demo_id }, undefined, false, 100);
  if (absent[0].type === 'event') assert.equal(absent[0].event.map_context, null);
});

test('pre009, denied grant and view/grant removal during optional read keep gameplay usable; other errors propagate', async () => {
  const denied = database({ available: false });
  const page = await denied.catalog.entries('12', { demoId: event.demo_id }, undefined, false, 100);
  if (page[0].type === 'event') assert.equal(page[0].event.map_context, null);
  assert.ok(!denied.calls.some((c) => c.sql.includes('LEFT JOIN serve.gameplay_map_context')));
  for (const failure of ['42P01', '42501']) {
    const db = database({ failure });
    const rows = await db.catalog.entries('12', { demoId: event.demo_id }, undefined, false, 100);
    if (rows[0].type === 'event') assert.equal(rows[0].event.map_context, null);
    assert.ok(db.calls.every((c) => !c.sql.includes('catalog.')));
  }
  const db = database({ failure: '57014' });
  await assert.rejects(db.catalog.entries('12', { demoId: event.demo_id }, undefined, false, 100), /synthetic/);
});

test('screenplay/sides route preserves UI environment/index contract; grant and policy revoked during paging suppress context', async () => {
  for (const scope of ['demoId=synthetic-demo', 'steamId=76561198000000000']) {
    for (const revoke of ['none', 'grant', 'policy']) {
      let access = true, epoch = '1';
      const app = Fastify();
      app.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.statusCode : 500).send({ error: error instanceof Error ? error.message : String(error) }));
      const catalog = {
        eventsAvailable: async () => true, mapContextAvailable: async () => access,
        entries: async (_s: string, _scope: unknown, after: unknown) => {
          if (after) {
            if (revoke === 'grant') access = false;
            if (revoke === 'policy') epoch = '2';
            return [];
          }
          return [{ type: 'event' as const, key, event: { ...event, map_context: mapContext(source) } }];
        }, texts: async () => [],
      };
      registerScreenplayRoutes(app, catalog, { policy: async () => epoch,
        snapshot: async () => ({ snapshot_id: '12', expires_at: new Date(Date.now() + 3600000).toISOString() }), lines: async () => [] }, 'synthetic-screenplay-secret-at-least-32-characters');
      try {
        const response = await app.inject('/api/screenplay?' + scope);
        assert.equal(response.statusCode, revoke === 'policy' ? 409 : 200);
        if (revoke === 'policy') assert.ok(!response.body.includes('bsp_sha256'));
        else {
          const body = response.json(), context = body.events[0].map_context;
          assert.deepEqual(body.entries[0].event, body.events[0]);
          if (revoke === 'grant') { assert.equal(context, null); assert.equal(body.events[0].environment_value, null); }
          else { assert.equal(context.landmark_index, 0); assert.equal(context.landmark_confidence, 0.55); assert.equal(context.entity_lump_authenticated, false); assert.equal(body.events[0].environment_value, 'EXT'); }
        }
      } finally { await app.close(); }
    }
  }
});

test('objective and nearby landmark remain separate, bounded assertions', () => {
 const context=mapContext({...source,landmark_name:'East Balcony'});
 assert.equal(context?.landmark_name,'East Balcony');
 const action={...event,kind:'teamplay_capture_blocked',objective_name:'Outer Yard',map_context:context};
 assert.equal(publicEvent(action,true).objective_name,'Outer Yard');
 assert.equal(publicEvent(action,false).map_context,null);
 assert.equal(publicEvent({...action,kind:'player_spawn'},true).objective_name,null);
 assert.equal(publicEvent({...action,objective_name:'#TOKEN'},true).objective_name,null);
 assert.equal(mapContext({...source,landmark_name:'A\nB'})?.landmark_name,null);
 assert.equal(mapContext({...source,landmark_name:'East Balcony',landmark_line_of_sight:false}),null);
});
