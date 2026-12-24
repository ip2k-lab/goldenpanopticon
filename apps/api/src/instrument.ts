// Preload before main.js (and thus before Fastify's ESM module is evaluated).
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { init } from '@sentry/node';
import { publicDsn, serverTunnel } from './telemetry-policy.js';
import { profileRateInvalid, profileSessionRate, serverTelemetryOptions, type ServerProfiling } from './telemetry.js';

const release = process.env.SENTRY_RELEASE ?? '';
const dsn = process.env.SENTRY_DSN;
const tunnel = serverTunnel(process.env.SENTRY_TUNNEL);
if (publicDsn(dsn) && /^[a-f0-9]{40}$/.test(release) && (!process.env.SENTRY_TUNNEL || tunnel)) {
  const root = fileURLToPath(new URL('./', import.meta.url));
  const files = new Set(readdirSync(root).filter(name => /^[A-Za-z0-9_-]+\.js$/.test(name)));
  init({ ...serverTelemetryOptions(dsn, release, root, files, await profiling()), tunnel });
}

/** The native profiler loads only when this process may profile; a missing or broken binary leaves the API running without it. */
async function profiling(): Promise<ServerProfiling | undefined> {
  const sessionSampleRate = profileSessionRate(process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE);
  if (profileRateInvalid(process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE)) console.error(JSON.stringify({ event: 'profiler_rate_invalid' }));
  if (sessionSampleRate <= 0) return undefined;
  try {
    const { nodeProfilingIntegration } = await import('@sentry/profiling-node');
    return { integration: nodeProfilingIntegration(), sessionSampleRate };
  } catch {
    console.error(JSON.stringify({ event: 'profiler_unavailable' }));
    return undefined;
  }
}
