// tools/check-shipped-telemetry.mjs, the smoke the image build runs on the staged
// broker subtree, here on the built dist. With the API's locked sentry-cli
// (installed in CI and in the image) it also runs on a debug-ID-injected copy,
// injected and stripped as tools/sentry/package-artifacts.mjs does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerTelemetryOptions } from '../src/broker-telemetry.js';
import { shippedTelemetryProblems } from '../tools/check-shipped-telemetry.mjs';

const broker = fileURLToPath(new URL('..', import.meta.url));

function sentryCli(): string | undefined {
  try {
    const require = createRequire(join(broker, '../api/package.json'));
    if (require('@sentry/cli/package.json').version !== '3.8.2') return undefined;
    return require('@sentry/cli').SentryCli.getPath();
  } catch {
    return undefined;
  }
}

test('the options turn off load-time channel injection and every default integration', () => {
  const options = brokerTelemetryOptions('https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', 'c'.repeat(40),
    'http://127.0.0.1:8789/envelope', 'serve', join(broker, 'dist') + '/', new Set(['main.js']));
  assert.equal(options.enableRuntimeChannelInjection, false);
  assert.equal(options.defaultIntegrations, false);
  assert.equal(options.sendClientReports, false);
  assert.deepEqual(options.tracePropagationTargets, []);
});

test('on the built dist the SDK loads from the subtree; debug IDs are required only of injected bytes', async () => {
  assert.deepEqual(await shippedTelemetryProblems(broker), []);
  const problems = await shippedTelemetryProblems(broker, { requireDebugIds: true });
  assert.ok(problems.some((problem) => problem === 'dist/main.js: no debug ID in the shipped bytes'), problems.join('\n'));
  assert.ok(problems.some((problem) => problem.startsWith('inventory: no debug_meta image for dist/inventory.js')), problems.join('\n'));
});

const cli = sentryCli();
test('on injected, map-stripped bytes every frame carries its file\'s debug ID', { skip: cli ? false : 'needs apps/api installed (sentry-cli 3.8.2)' }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tf2-broker-injected-'));
  try {
    const root = join(scratch, 'media-broker');
    cpSync(join(broker, 'dist'), join(root, 'dist'), { recursive: true });
    cpSync(join(broker, 'package.json'), join(root, 'package.json'));
    symlinkSync(join(broker, 'node_modules'), join(root, 'node_modules'));
    const injected = spawnSync(cli!, ['sourcemaps', 'inject', join(root, 'dist')], {
      env: { PATH: process.env.PATH, HOME: '/nonexistent', SENTRY_LOAD_DOTENV: '0', SENTRY_PROPERTIES: '/nonexistent' },
      encoding: 'utf8',
    });
    assert.equal(injected.status, 0, injected.stderr);
    for (const name of readdirSync(join(root, 'dist'))) {
      const path = join(root, 'dist', name);
      if (name.endsWith('.map')) rmSync(path);
      else if (name.endsWith('.js'))
        writeFileSync(path, readFileSync(path, 'utf8').replace(/^\/\/[#@] sourceMappingURL=.*(?:\r?\n|$)/gm, ''));
    }
    assert.deepEqual(await shippedTelemetryProblems(root, { requireDebugIds: true }), []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
