import { memoryMedia } from './media-fixture.js';
/** Synthetic-only visual smoke server. Removes its own scratch on normal exit/signals. */
import staticFiles from '@fastify/static';
import { resolve } from 'node:path';
import { registerDiscoveryRoutes } from '../src/discovery.js';
import { buildServer } from '../src/server.js';
import type { Catalog, Clip } from '../src/catalog.js';
const clip: Clip = {
  clip_id: 'synthetic_001',
  speaker_name: 'Blue Medic <script>',
  steam_id: '76561198000000000',
  recorded_at: '2026-11-15T18:00:00Z',
  round_time_ms: 12400,
  transcript: 'Medic ready. Let’s move through the left side together.',
  audio_path: 'synthetic.wav',
  duration_ms: 3400,
  audio_bytes: 0,
  audio_sha256: '0'.repeat(64),
  demo_id: 'synthetic-demo',
  map: 'cp_synthetic',
  round_number: 1,
  demo_time_ms: 12400,
  identity_state: 'synthetic identity',
  quality: 'synthetic transcript',
};
const catalog: Catalog = {
  policy: async () => '0',
  snapshot: async () => ({
    snapshot_id: '1',
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  }),
  search: async (_s, _f, after, _limit, ids) =>
    after || (ids && !ids.includes(clip.clip_id)) ? [] : [clip],
  summary: async () => ({ count: 1, bytes: 0 }),
};
const app = buildServer(catalog, memoryMedia(), 'synthetic-preview-signing-key-32-characters');
registerDiscoveryRoutes(app, {
  policy: catalog.policy,
  transcripts: async function* () {
    yield clip.transcript;
  },
  snapshot: catalog.snapshot,
  words: async () => [
    { text: 'Medic', occurrences: 12 },
    { text: 'left', occurrences: 7 },
    { text: 'ready', occurrences: 5 },
    { text: 'together', occurrences: 3 },
    { text: '<script>', occurrences: 1 },
  ],
  phrases: async () => [
    { clip_id: 'synthetic_001', transcript: 'Medic ready' },
    { clip_id: 'synthetic_002', transcript: 'left together' },
  ],
});
await app.register(staticFiles, { root: resolve(import.meta.dirname, '../../web/dist') });
await app.listen({ port: 3199, host: '127.0.0.1' });
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => void app.close().then(() => process.exit()));
