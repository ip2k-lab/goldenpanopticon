// tf2-media-broker
//   main.js serve              socket-activated (LISTEN_FDS=1, fd 3) broker for the API
//   main.js inventory <nonce>  bucket listing and live probe into $STATE_DIRECTORY/<nonce>.jsonl.gz
//
// Environment (the deployment role tf2_cloud_origin sets all of these):
//   MEDIA_S3_ENDPOINT, MEDIA_S3_BUCKET, MEDIA_S3_REGION   required
//   MEDIA_S3_PREFIX            object prefix, default "blobs/"
//   MEDIA_S3_CREDENTIAL_FILE   JSON {"access_key_id","secret_access_key"}; default $CREDENTIALS_DIRECTORY/spaces-read
//   MEDIA_ALLOWLIST            serve only: the selected generation's media.allow
//   MEDIA_S3_PATH_STYLE=1      tests only (local S3 servers on an IP address)
//   MEDIA_BROKER_LISTEN_PATH   tests only: listen on this unix socket path instead of socket activation
//   SENTRY_DSN, SENTRY_RELEASE, SENTRY_TUNNEL   optional; read by the --import ./dist/instrument.js preload
import { createServer } from 'node:http';
import { brokerHandler, s3Client } from './broker.js';
import { required, settingsFromEnvironment, UsageError } from './config.js';
import { InventoryFailure, NONCE, runInventory } from './inventory.js';
import { MediaAllowlist } from './media-allowlist.js';
import { closeTelemetry, reportFailure } from './telemetry-hooks.js';

async function serve() {
  const settings = settingsFromEnvironment();
  // A malformed allowlist refuses to start; the API then answers 503.
  const path = required('MEDIA_ALLOWLIST');
  let allowlist: MediaAllowlist;
  try {
    allowlist = MediaAllowlist.load(path);
  } catch {
    throw new UsageError('the media allowlist is missing or malformed');
  }
  const server = createServer(
    brokerHandler({ s3: s3Client(settings), bucket: settings.bucket, prefix: settings.prefix, allowlist }),
  );
  const activated = process.env.LISTEN_FDS === '1' && process.env.LISTEN_PID === String(process.pid);
  const testPath = process.env.MEDIA_BROKER_LISTEN_PATH;
  if (!activated && !testPath) throw new UsageError('serve needs socket activation (LISTEN_FDS=1)');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(activated ? { fd: 3 } : { path: testPath }, resolve);
  });
  console.log(JSON.stringify({ event: 'media_broker_ready', entries: allowlist.count }));
  // Flush telemetry (bounded at 2 s) before either exit.
  const exit = () => void closeTelemetry().then(() => process.exit(0));
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => {
      server.close(exit);
      server.closeIdleConnections();
      setTimeout(exit, 5000).unref();
    });
}

async function inventory(nonce: string | undefined) {
  if (!nonce || !NONCE.test(nonce)) throw new UsageError('inventory needs a nonce');
  // systemd sets STATE_DIRECTORY (colon-separated when a unit has several).
  const directory = process.env.STATE_DIRECTORY?.split(':')[0];
  if (!directory) throw new UsageError('STATE_DIRECTORY is required');
  const settings = settingsFromEnvironment();
  const result = await runInventory({ s3: s3Client(settings), bucket: settings.bucket, prefix: settings.prefix, nonce, directory });
  console.log(JSON.stringify({ event: 'media_inventory_complete', ...result }));
}

const [mode, argument, ...rest] = process.argv.slice(2);
try {
  if (mode === 'serve' && argument === undefined) await serve();
  else if (mode === 'inventory' && rest.length === 0) {
    await inventory(argument);
    await closeTelemetry();
  } else throw new UsageError('usage: main.js serve | main.js inventory <nonce>');
} catch (error) {
  // Fixed text only: never a key, endpoint, bucket or digest.
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof UsageError || error instanceof InventoryFailure ? error.message
    : typeof code === 'string' && /^[A-Z_]{2,40}$/.test(code) ? code : (error as Error)?.name ?? 'failed';
  console.error(JSON.stringify({ event: mode === 'inventory' ? 'media_inventory_failed' : 'media_broker_failed', error: message }));
  process.exitCode = error instanceof UsageError ? 2 : 1;
  // exitCode, not a throw: the SDK's global handlers never see this, so report it here.
  reportFailure(error);
  await closeTelemetry();
}
