import { fixtureTakes } from './mememelder-fixture-takes.js';
/** Synthetic-only browser acceptance fixture; owns and removes its media scratch. */
import staticFiles from '@fastify/static';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { memoryMedia } from './media-fixture.js';
import { buildServer } from '../src/server.js';
import type { Catalog, Clip } from '../src/catalog.js';
import { registerDiscoveryRoutes } from '../src/discovery.js';
import { registerMememelderRoutes } from '../src/mememelder.js';
import {
  registerMememelderVocabularyRoutes,
  type VocabularyWord,
} from '../src/mememelder-vocabulary.js';
import { encodeRemixWav } from '../src/remix-media.js';
const media = memoryMedia();
const wav = encodeRemixWav(Buffer.alloc(48000 * 2)); // Silence, not recorded or synthesized speech.
media.add(wav);
// Page two includes a deterministic PCM take with a different waveform; no corpus media is used.
const takeCount = 70;
const goPcm = Buffer.alloc(takeCount * 1000 * 2);
for (let take = 0; take < takeCount; take++)
  for (let sample = 0; sample < 1000; sample++)
    goPcm.writeInt16LE((take + 1) * 50 * (sample % 20 < 10 ? 1 : -1), (take * 1000 + sample) * 2);
const goWav = encodeRemixWav(goPcm);
media.add(goWav);
const goHash = createHash('sha256').update(goWav).digest('hex');
const steamid = '76561198000000000',
  sparse = '76561198000000001';
const list = [
  'go',
  'left',
  'now',
  "don't",
  'ready',
  'together',
  'move',
  'medic',
  'hello',
  'right',
  'hold',
  'wait',
  'thanks',
  'yes',
  'no',
  'push',
  'back',
  'forward',
  'here',
  'there',
  'the',
  'and',
  'we',
  'can',
  'this',
  'that',
  'team',
  'good',
  'nice',
  'again',
  'stop',
  'watch',
  'behind',
  'point',
  'rocket',
  'extraordinarilylongrecordedword',
  'हिन्दी',
  'café',
];
const words: VocabularyWord[] = list.map((token, index) => ({ token, count: 240 - index * 6 }));
const snapshot = async () => ({
  snapshot_id: '1',
  expires_at: new Date(Date.now() + 3600000).toISOString(),
});
const clip: Clip = {
  clip_id: 'synthetic-line',
  speaker_name: 'Synthetic Scout',
  steam_id: steamid,
  recorded_at: '2026-11-15T18:00:00Z',
  round_time_ms: 12000,
  transcript: 'go left now',
  audio_path: 'synthetic.wav',
  duration_ms: 2000,
  audio_bytes: wav.length,
  audio_sha256: createHash('sha256').update(wav).digest('hex'),
  demo_id: 'synthetic-demo',
  map: 'cp_synthetic',
  round_number: 1,
  demo_time_ms: 12000,
  identity_state: 'synthetic',
  quality: 'clean',
};
const catalog: Catalog = {
  policy: async () => '0',
  snapshot,
  search: async (_s, _f, after) => (after ? [] : [clip]),
  summary: async () => ({ count: 1, bytes: wav.length }),
};
const app = buildServer(catalog, media, 'synthetic-preview-signing-key-32-characters');
registerDiscoveryRoutes(app, {
  policy: catalog.policy,
  snapshot,
  transcripts: async function* () {
    yield clip.transcript;
  },
  words: async () => [],
  phrases: async () => [],
});
registerMememelderRoutes(
  app,
  {
    policyEpoch: catalog.policy,
    snapshot,
    ...fixtureTakes,
    speakerHandle: async () => 'Synthetic',
    speakers: async (_snapshot, q) =>
      [
        { steamid, name: 'Synthetic Scout', clip_count: 40 },
        { steamid: sparse, name: 'Sparse synthetic speaker', clip_count: 1 },
      ].filter(
        (speaker) =>
          !q || speaker.name.toLowerCase().includes(q.toLowerCase()) || speaker.steamid === q,
      ),
    words: async (_snapshot, id, tokens) =>
      id !== steamid
        ? []
        : words
            .filter((word) => tokens.includes(word.token))
            .map((word) => ({
              clip_id: clip.clip_id,
              word_index: list.indexOf(word.token),
              text: word.token,
              start_sample: list.indexOf(word.token) * 1000,
              end_sample: list.indexOf(word.token) * 1000 + 800,
              sample_rate: 24000,
              frame_count: 48000,
              alignment_status: 'aligned',
              alignment_confidence: -0.1,
              audio_path: clip.audio_path,
              audio_sha256: clip.audio_sha256,
              audio_bytes: wav.length,
              duration_ms: 2000,
              quality: 'clean',
            }))
            .flatMap((base) => base.text !== 'go' ? [base] :
              Array.from({ length: takeCount }, (_, i) => ({
                ...base, clip_id: 'synthetic-go-takes', word_index: i,
                audio_path: 'go-takes.wav', audio_sha256: goHash, audio_bytes: goWav.length,
                start_sample: i * 1000, end_sample: i * 1000 + 800,
                frame_count: takeCount * 1000, duration_ms: Math.ceil(takeCount * 1000 / 24),
              }))),
    current: async (_snapshot, id, ids) => (id === steamid ? ids : []),
  },
  media,
);
registerMememelderVocabularyRoutes(app, {
  policyEpoch: catalog.policy,
  snapshot,
  vocabulary: async (_snapshot, id, prefix, limit) =>
    id === steamid ? words.filter((word) => word.token.startsWith(prefix)).slice(0, limit) : [],
  continuations: async (_snapshot, id, context, prefix, limit) =>
    id === steamid && context.at(-1) === 'go'
      ? words
          .filter(
            (word) =>
              ['left', 'right', 'now'].includes(word.token) && word.token.startsWith(prefix),
          )
          .slice(0, limit)
      : [],
});
app.get('/api/speakers/:id/avatar', async (_req, reply) =>
  reply
    .type('image/png')
    .send(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    ),
);
await app.register(staticFiles, { root: resolve(import.meta.dirname, '../../web/dist') });
await app.listen({ port: 3198, host: '127.0.0.1' });
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => void app.close().then(() => process.exit()));
