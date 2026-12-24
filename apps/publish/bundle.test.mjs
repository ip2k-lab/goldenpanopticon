import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBundle, importBundle } from './bundle.mjs';
test('portable bundle rejects altered media before database access', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf2-bundle-'));
  try {
    await mkdir(path.join(root, 'lines'));
    await writeFile(path.join(root, 'lines', 't.wav'), 'synthetic');
    await writeFile(
      path.join(root, 'manifest.json'),
      JSON.stringify({
        schema_version: 2,
        audio_format: 'wav_pcm16',
        transmissions: [{ id: 't000001', path: 'lines/t.wav' }],
      }),
    );
    await writeFile(path.join(root, 'asr.jsonl'), '{}\n');
    const dest = path.join(root, 'bundle');
    await createBundle(path.join(root, 'manifest.json'), path.join(root, 'asr.jsonl'), dest);
    await writeFile(path.join(dest, 'input', 'lines', 't.wav'), 'changed');
    await assert.rejects(
      importBundle(dest, path.join(root, 'media'), 'not-a-database'),
      /verification failed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
