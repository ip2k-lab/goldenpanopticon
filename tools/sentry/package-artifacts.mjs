// Token-free, offline symbol packaging. Run after all three production compilers (web, API, media broker),
// before the broker runtime is staged and before any archive/hash.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const release = process.env.SENTRY_RELEASE;
if (!/^[a-f0-9]{40}$/.test(release ?? '')) throw new Error('SENTRY_RELEASE must be the exact source SHA');
const output = resolve(process.argv[2] ?? join(root, 'sentry-artifacts'));
if (output === root || output.startsWith(join(root, 'apps') + '/')) throw new Error('Private artifacts must be outside runtime apps');
const require = createRequire(join(root, 'apps/api/package.json'));
const cli = require('@sentry/cli').SentryCli.getPath();
const version = require('@sentry/cli/package.json').version;
if (version !== '3.8.2') throw new Error('Unexpected Sentry CLI version');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Vite 8 (Rolldown) puts its own module helpers in this one chunk and writes no map for it. It has no
// original source, so it gets an empty map, as other generated helpers have. No other script may lack one.
const bundlerHelpers = /^assets\/rolldown-runtime-[\w-]{8}\.js$/;
const files = [];
// An existing directory may contain a prior build. Refuse rather than mix releases.
await mkdir(output, { mode: 0o700 });
let complete = false;
try {
async function walk(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Symbol packaging refuses symlinks');
    if (entry.isDirectory()) found.push(...await walk(join(directory, entry.name)));
    else if (entry.isFile()) found.push(join(directory, entry.name));
  }
  return found.sort();
}
for (const [tier, relative] of [['web', 'apps/web/dist'], ['api', 'apps/api/dist'], ['broker', 'apps/media-broker/dist']]) {
  const directory = join(root, relative);
  const paths = await walk(directory);
  const javascript = paths.filter(path => path.endsWith('.js'));
  if (!javascript.length) throw new Error('Missing production JavaScript');
  // Vite hidden maps have no reference. Supply a temporary local reference for the official injector.
  for (const path of javascript) {
    const text = await readFile(path, 'utf8');
    await readFile(path + '.map').catch(error => {
      if (error.code !== 'ENOENT' || tier !== 'web' || !bundlerHelpers.test(path.slice(directory.length + 1))) throw error;
      paths.push(path + '.map'); // Removed with the other maps below.
      return writeFile(path + '.map', JSON.stringify({ version: 3, names: [], sources: [], sourcesContent: [], mappings: '' }));
    });
    if (!/sourceMappingURL=/.test(text)) await writeFile(path, text + '\n//# sourceMappingURL=' + path.split('/').at(-1) + '.map\n');
  }
  const injected = spawnSync(cli, ['sourcemaps', 'inject', directory], {
    env: { PATH: process.env.PATH, HOME: '/nonexistent', SENTRY_LOAD_DOTENV: '0', SENTRY_PROPERTIES: '/nonexistent' },
    encoding: 'utf8',
  });
  if (injected.status !== 0) throw new Error('Sentry debug-ID injection failed');
  for (const path of javascript) {
    const map = JSON.parse(await readFile(path + '.map', 'utf8'));
    // CLI omits sourcesContent for an entirely generated helper. Canonicalize the empty set.
    if (Array.isArray(map.sources) && !map.sources.length && map.sourcesContent == null) map.sourcesContent = [];
    const id = map.debug_id ?? map.debugId;
    if (!uuid.test(id ?? '') || !Array.isArray(map.sources) ||
        !Array.isArray(map.sourcesContent) || map.sourcesContent.length !== map.sources.length ||
        map.sourcesContent.some(source => typeof source !== 'string')) throw new Error('Missing original sources/debug ID');
    // Project sources are private artifacts. Bundled upstream sources remain under their own licenses.
    if (map.sources.some(source => /^(?:https?:|file:)/i.test(source))) throw new Error('Unexpected external original-source URL');
    const js = (await readFile(path, 'utf8')).replace(/^\/\/[#@] sourceMappingURL=.*(?:\r?\n|$)/gm, '');
    if (!js.includes('debugId=' + id)) throw new Error('JavaScript/source-map debug IDs disagree');
    await writeFile(path, js);
    for (const [source, bytes] of [[path, js], [path + '.map', JSON.stringify(map)]]) {
      const name = tier + '/' + source.slice(directory.length + 1);
      await mkdir(dirname(join(output, name)), { recursive: true, mode: 0o700 });
      await writeFile(join(output, name), bytes, { mode: 0o600 });
      files.push({ path: name, sha256: sha(bytes), debug_id: id });
    }
  }
  // No source maps, public original source, or sourceMappingURL survives in runtime dist.
  for (const path of paths.filter(path => path.endsWith('.map'))) await rm(path);
}
await copyFile(cli, join(output, 'sentry-cli'));
await chmod(join(output, 'sentry-cli'), 0o700);
await writeFile(join(output, 'manifest.json'), JSON.stringify({ schema_version: 1, release,
  cli_version: version, cli_sha256: sha(await readFile(cli)), files: files.sort((a, b) => a.path.localeCompare(b.path)) }, null, 2) + '\n', { mode: 0o600 });
complete = true;
console.log(JSON.stringify({ release, private_symbol_files: files.length, runtime_maps: 0 }));
} finally {
  // Only this invocation created output. Never remove an existing directory or another build.
  if (!complete) await rm(output, { recursive: true });
}
