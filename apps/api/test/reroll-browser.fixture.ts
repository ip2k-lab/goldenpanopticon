import { fixtureTakes } from './mememelder-fixture-takes.js';
/** Disposable synthetic fixture for real Chrome acceptance; never imported by the app. */
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { memoryMedia } from './media-fixture.js';
import { registerMememelderRoutes } from '../src/mememelder.js';
import { encodeRemixWav } from '../src/remix-media.js';
import type { RemixCatalog, RemixWord } from '../src/remix-catalog.js';
if (process.env.MEMEMELDER_BROWSER_FIXTURE !== 'synthetic-only')
  throw new Error('Explicit synthetic fixture opt-in required');
const media = memoryMedia();
const app = Fastify();
const steamid = '76561198000000000';
let mode = 'alternatives';
const rows: RemixWord[] = [];
for (const [clip, sign] of [
  ['a', 1],
  ['b', -1],
] as const) {
  const pcm = Buffer.alloc(24000 * 2);
  for (let i = 0; i < 24000; i++)
    pcm.writeInt16LE(Math.round(sign * (2000 + i / 20)), i * 2);
  const wav = encodeRemixWav(pcm);
  media.add(wav);
  for (const [index, text] of ['hello', 'there'].entries())
    rows.push({
      clip_id: clip,
      word_index: index * 10,
      text,
      start_sample: index * 12000,
      end_sample: index * 12000 + 10000,
      sample_rate: 24000,
      frame_count: 24000,
      alignment_status: 'aligned',
      alignment_confidence: clip === 'a' ? 1 : 0,
      audio_path: `${clip}.wav`,
      audio_sha256: createHash('sha256').update(wav).digest('hex'),
      audio_bytes: wav.length,
      duration_ms: 1000,
      quality: 'clean',
    });
}
const catalog: RemixCatalog = {
  policyEpoch: async () => '0',
  snapshot: async () => ({
    snapshot_id: '7',
    expires_at: '2099-01-01T00:00:00Z',
  }),
  ...fixtureTakes,
  speakerHandle: async () => 'Synthetic',
  speakers: async () => [{ steamid, name: 'Synthetic speaker', clip_count: 2 }],
  words: async () => {
    if (mode === 'failure') throw new Error('Synthetic temporary failure');
    return mode === 'single' ? rows.filter((w) => w.clip_id === 'a') : rows;
  },
  current: async (_snapshot, _id, ids) => ids,
};
registerMememelderRoutes(app, catalog, media);
app.get('/api/search', async () => ({
  snapshot: '7',
  clips: [],
  count: 0,
  bytes: 0,
  token: '',
  next: null,
  expires: '2099-01-01T00:00:00Z',
}));
app.get('/api/mememelder/vocabulary', async () => ({
  snapshot: '7',
  steamid,
  prefix: '',
  has_more: false,
  words: [
    { token: 'hello', count: 2 },
    { token: 'there', count: 2 },
  ],
}));
app.post('/api/mememelder/complete', async (req) => ({
  ...(req.body as object),
  replace: { start: 0, end: 0 },
  prefix: '',
  context: [],
  suggestions: [],
}));
app.post('/api/phrases/suggest', async () => ({ suggestions: [] }));
app.get('/api/speakers/:id/avatar', async (_req, reply) => reply.code(404).send());
app.post('/__test/mode', async (req) => {
  const next = (req.body as { mode: string }).mode;
  if (!['alternatives', 'single', 'failure'].includes(next))
    throw new Error('Unknown synthetic mode');
  mode = next;
  return { mode };
});
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await app.close();
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => void close());
const ttl = setTimeout(() => void close(), 15 * 60 * 1000);
ttl.unref();
try {
  await app.listen({ host: '127.0.0.1', port: 3100 });
  console.log('Synthetic fixture ready on 127.0.0.1:3100; expires in 15 minutes');
} catch (error) {
  await close();
  throw error;
}
