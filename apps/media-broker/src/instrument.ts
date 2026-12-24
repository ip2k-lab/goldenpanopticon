// Preload: node --import ./dist/instrument.js dist/main.js <mode>
// Sentry starts only with a public SENTRY_DSN, a 40-hex SENTRY_RELEASE and a
// loopback SENTRY_TUNNEL (the units allow no other egress). Otherwise this does
// nothing and the SDK is never loaded.
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loopbackTunnel, publicDsn, RELEASE, telemetryMode } from './broker-telemetry-policy.js';

const dsn = process.env.SENTRY_DSN;
const release = process.env.SENTRY_RELEASE ?? '';
const tunnel = loopbackTunnel(process.env.SENTRY_TUNNEL);
if (publicDsn(dsn) && RELEASE.test(release) && tunnel) {
  const root = fileURLToPath(new URL('./', import.meta.url));
  const files = new Set(readdirSync(root).filter((name) => /^[A-Za-z0-9_-]+\.js$/.test(name)));
  const { brokerTelemetryOptions, startBrokerTelemetry } = await import('./broker-telemetry.js');
  startBrokerTelemetry(brokerTelemetryOptions(dsn, release, tunnel, telemetryMode(process.argv), root, files));
}
