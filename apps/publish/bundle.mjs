import { readFile, writeFile, mkdir, copyFile, realpath, rename, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { publish } from './publish.mjs';
async function sha(p) {
  const h = createHash('sha256');
  for await (const b of createReadStream(p)) h.update(b);
  return h.digest('hex');
}
async function safe(root, rel) {
  if (typeof rel !== 'string' || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..'))
    throw Error('unsafe path');
  const base = await realpath(root),
    p = await realpath(path.join(base, rel));
  if (!p.startsWith(base + path.sep)) throw Error('path escapes bundle');
  return p;
}
export async function createBundle(manifest, asr, out) {
  const m = JSON.parse(await readFile(manifest));
  if (m.schema_version !== 2 || m.audio_format !== 'wav_pcm16' || !Array.isArray(m.transmissions))
    throw Error('invalid manifest');
  const stage = out + '.staging-' + randomUUID();
  await mkdir(stage, { recursive: false, mode: 0o700 });
  try {
    await mkdir(path.join(stage, 'input'));
    await copyFile(manifest, path.join(stage, 'input', 'manifest.json'));
    await copyFile(asr, path.join(stage, 'asr.jsonl'));
    const files = ['input/manifest.json', 'asr.jsonl'];
    for (const t of m.transmissions) {
      const src = await safe(path.dirname(manifest), t.path),
        rel = path.join('input', t.path);
      if (files.includes(rel)) throw Error('duplicate bundle path');
      await mkdir(path.dirname(path.join(stage, rel)), { recursive: true, mode: 0o700 });
      await copyFile(src, path.join(stage, rel));
      files.push(rel);
    }
    const entries = [];
    for (const f of files.sort()) entries.push({ path: f, sha256: await sha(path.join(stage, f)) });
    await writeFile(
      path.join(stage, 'bundle.json'),
      JSON.stringify({ schema_version: 1, files: entries }) + '\n',
      { mode: 0o600 },
    );
    await rename(stage, out);
  } catch (e) {
    await rm(stage, { recursive: true, force: true });
    throw e;
  }
}
export async function importBundle(root, mediaRoot, databaseUrl) {
  const index = JSON.parse(await readFile(await safe(root, 'bundle.json')));
  if (index.schema_version !== 1 || !Array.isArray(index.files)) throw Error('invalid bundle');
  const seen = new Set();
  for (const f of index.files) {
    if (
      seen.has(f.path) ||
      !/^[a-f0-9]{64}$/.test(f.sha256) ||
      (await sha(await safe(root, f.path))) !== f.sha256
    )
      throw Error('bundle verification failed');
    seen.add(f.path);
  }
  if (!seen.has('input/manifest.json') || !seen.has('asr.jsonl'))
    throw Error('bundle missing inputs');
  const manifest = await safe(root, 'input/manifest.json');
  const m = JSON.parse(await readFile(manifest));
  for (const t of m.transmissions)
    if (!seen.has(path.join('input', t.path))) throw Error('bundle missing media');
  return publish({
    manifestPath: manifest,
    asrPath: await safe(root, 'asr.jsonl'),
    mediaRoot,
    databaseUrl,
  });
}
const [op, a, b, c] = process.argv.slice(2);
if (op === 'create' && a && b && c) createBundle(a, b, c).catch(fail);
else if (op === 'import' && a && b)
  importBundle(a, b, process.env.DATABASE_URL)
    .then((x) => console.log(JSON.stringify(x)))
    .catch(fail);
else if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  console.error(
    'usage: node bundle.mjs create MANIFEST ASR_JSONL NEW_DIR | import BUNDLE_DIR MEDIA_DIR',
  );
  process.exitCode = 2;
}
function fail(e) {
  console.error(e.message);
  process.exitCode = 1;
}
