/// <reference types="vite/client" />
// First: hold uncaught errors and rejections while telemetry is still starting. A throw that
// aborts this module's own import graph stops mount(), so telemetry never starts and it is dropped.
import { dropPreInitErrors } from './telemetry-preinit';
import { createApp } from 'vue';
import App from './App.vue';
import './style.css';
import { publicDsn } from './telemetry-policy';

const app = createApp(App);

async function enableTelemetry() {
  const response = await fetch('/telemetry.json', { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(1500) });
  if (!response.ok) return;
  const { dsn, release, benchmark_run, relay } = await response.json();
  if (!publicDsn(dsn) || typeof release !== 'string' || !/^[a-f0-9]{40}$/.test(release)) return;
  const { startTelemetry } = await import('./telemetry');
  await startTelemetry(app, dsn, release, benchmark_run, relay);
}
// Register tracing before mount starts route data requests. A missing telemetry
// endpoint cannot hold the first view beyond the bounded configuration request.
async function mount() {
  if (import.meta.env.PROD) {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([enableTelemetry().catch(() => {}).finally(dropPreInitErrors), new Promise<void>(resolve => { deadline = setTimeout(resolve, 1500); })]);
    } finally { clearTimeout(deadline); }
  } else dropPreInitErrors();
  app.mount('#app');
}
void mount();
