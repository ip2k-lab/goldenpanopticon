// The release bundle's broker subtree must pass the deployment's installer rule:
// readable by tf2_media (directories o+rx, files o+r) and closed (no symlink
// out, nothing writable by group or other).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeTreeProblems } from '../tools/check-runtime-tree.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** A tree shaped like the shipped one: dist, package files, node_modules with a .bin link. */
function withTree(change: (root: string) => void) {
  const scratch = mkdtempSync(join(tmpdir(), 'broker-tree-'));
  try {
    const root = join(scratch, 'media-broker');
    for (const dir of ['', 'dist', 'node_modules', 'node_modules/pkg', 'node_modules/.bin']) {
      mkdirSync(join(root, dir), { recursive: true });
      chmodSync(join(root, dir), 0o755);
    }
    for (const file of ['dist/main.js', 'package.json', 'package-lock.json', 'node_modules/pkg/index.js']) {
      writeFileSync(join(root, file), 'synthetic\n');
      chmodSync(join(root, file), 0o644);
    }
    writeFileSync(join(root, 'node_modules/pkg/cli.js'), 'synthetic\n');
    chmodSync(join(root, 'node_modules/pkg/cli.js'), 0o755);
    symlinkSync('../pkg/cli.js', join(root, 'node_modules/.bin/pkg'));
    writeFileSync(join(scratch, 'outside.js'), 'synthetic\n');
    change(root);
    return runtimeTreeProblems(root);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('a world-readable tree with an internal relative symlink passes', () => {
  assert.deepEqual(withTree(() => {}), []);
});

test('a source map inside a dependency is not refused', () => {
  assert.deepEqual(withTree((r) => {
    writeFileSync(join(r, 'node_modules/pkg/index.js.map'), '{}');
    chmodSync(join(r, 'node_modules/pkg/index.js.map'), 0o644);
  }), []);
});

test('each way out of the installer rule is refused at its path', () => {
  const cases: [string, (root: string) => void, string][] = [
    ['dist/main.js', (r) => chmodSync(join(r, 'dist/main.js'), 0o600), 'not o+r'],
    ['dist', (r) => chmodSync(join(r, 'dist'), 0o750), 'not o+rx'],
    ['node_modules/pkg', (r) => chmodSync(join(r, 'node_modules/pkg'), 0o754), 'not o+rx'],
    ['.', (r) => chmodSync(r, 0o700), 'not o+rx'],
    ['package.json', (r) => chmodSync(join(r, 'package.json'), 0o664), 'group/other-writable'],
    ['dist', (r) => chmodSync(join(r, 'dist'), 0o757), 'group/other-writable'],
    ['node_modules/.bin/out', (r) => symlinkSync('../../../outside.js', join(r, 'node_modules/.bin/out')), 'leaves the subtree'],
    ['node_modules/.bin/abs', (r) => symlinkSync(join(r, 'package.json'), join(r, 'node_modules/.bin/abs')), 'absolute symlink'],
    ['node_modules/.bin/gone', (r) => symlinkSync('../pkg/missing.js', join(r, 'node_modules/.bin/gone')), 'dangling symlink'],
    ['dist/copy.js', (r) => linkSync(join(r, 'dist/main.js'), join(r, 'dist/copy.js')), 'hardlinked'],
    ['dist/main.js.map', (r) => { writeFileSync(join(r, 'dist/main.js.map'), '{}'); chmodSync(join(r, 'dist/main.js.map'), 0o644); },
      'source map in the shipped dist'],
  ];
  for (const [path, change, problem] of cases) {
    const problems = withTree(change);
    assert.ok(
      problems.some((p) => p.path === path && p.problem.includes(problem)),
      `${path} (${problem}): ${JSON.stringify(problems)}`,
    );
  }
});

test('a missing tree is refused', () => {
  assert.deepEqual(runtimeTreeProblems(join(tmpdir(), 'broker-tree-absent-' + process.pid)), [{ path: '.', problem: 'missing' }]);
});

test('the release bundle exports the broker only from the normalised, checked stage', () => {
  const dockerfile = readFileSync(join(here, '../../api/Dockerfile'), 'utf8');
  const [compiled, rest] = dockerfile.split(/^FROM scratch AS release-bundle$/m);
  assert.ok(rest, 'release-bundle stage present');
  const bundle = rest.split(/^FROM /m)[0]!;
  const into = bundle.split('\n').filter((line) => line.includes('/runtime/apps/media-broker'));
  assert.deepEqual(into, ['COPY --from=compiled /app/media-broker-runtime /runtime/apps/media-broker'],
    'the subtree comes from one staged directory');
  const stage = compiled!.indexOf('/app/media-broker-runtime');
  const normalise = compiled!.indexOf('chmod -R a+rX,go-w,ug-s,a-t /app/media-broker-runtime');
  const check = compiled!.indexOf('node apps/media-broker/tools/check-runtime-tree.mjs /app/media-broker-runtime');
  const smoke = compiled!.indexOf('RUN --network=none node apps/media-broker/tools/check-shipped-telemetry.mjs --require-debug-ids /app/media-broker-runtime');
  assert.ok(stage >= 0 && normalise > stage && smoke > normalise && check > smoke,
    'staged, then normalised, then smoke-tested with debug IDs required, then checked');
  assert.ok(compiled!.includes('COPY apps/media-broker/tools/check-runtime-tree.mjs apps/media-broker/tools/check-shipped-telemetry.mjs apps/media-broker/tools/'),
    'both tools are in the build stage');
  // Debug IDs go into the bytes that ship: the broker tier is packaged (injected,
  // maps stripped) from apps/media-broker/dist before that dist is staged.
  const build = compiled!.indexOf('npm run build --prefix apps/media-broker');
  const packaged = compiled!.indexOf('node tools/sentry/package-artifacts.mjs');
  assert.ok(build >= 0 && packaged > build && stage > packaged, 'built, then packaged, then staged');
  const packager = readFileSync(join(here, '../../../tools/sentry/package-artifacts.mjs'), 'utf8');
  assert.ok(packager.includes("['broker', 'apps/media-broker/dist']"), 'the packager has a broker tier on the staged dist');
});
