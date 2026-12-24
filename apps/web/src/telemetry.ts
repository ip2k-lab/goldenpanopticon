export { traceArchiveAction } from './telemetry-actions';
import type { App } from 'vue';
import { init, attachErrorHandler, browserTracingIntegration, captureException, dedupeIntegration,
  globalHandlersIntegration, linkedErrorsIntegration, startInactiveSpan } from '@sentry/vue';
import { operation, pageGroup, propagationTargets, deferredSafeError, safeSpan, browserTunnel } from './telemetry-policy';
import { browserBenchmark, installBenchmarkFetch } from './telemetry-benchmark';
import { replayPreInitErrors, takePreInitErrors } from './telemetry-preinit';

export async function startTelemetry(app: App, dsn: string, release: string, trustedRun?: unknown, relay?: unknown) {
  const tunnel = browserTunnel(relay);
  if (relay !== undefined && !tunnel) return;
  const benchmark = browserBenchmark(trustedRun);
  if (benchmark) installBenchmarkFetch(benchmark);
  const page = () => pageGroup(location.hash);
  const assets = new Set<string>();
  // Inventory is needed only for exception frames, never block initial route requests;
  // error events wait for it instead (at most the fetch timeout).
  const inventoryLoaded = (async () => {
  try {
    const response = await fetch('/telemetry-assets.json', { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(1500) });
    const inventory = response.ok ? await response.json() : null;
    if (inventory?.schema_version === 1 && inventory.release === release && Array.isArray(inventory.assets)) {
      for (const path of inventory.assets) if (typeof path === 'string' && /^\/assets\/[A-Za-z0-9_.-]+\.js$/.test(path) && !path.includes('..')) assets.add(path);
    }
  } catch { /* Errors remain useful without frames if the deployed inventory is unavailable. */ }
  return assets;
  })();
  // Errors from before this point; the SDK's global handlers cover everything after init.
  const early = takePreInitErrors();
  init({
    dsn, release, tunnel, environment: 'production', sendClientReports: false,
    parentSpanIsAlwaysRootSpan: false,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      graphQL: { document: false, variables: false }, genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false },
      databaseQueryData: false, queues: false, stackFrameVariables: false, frameContextLines: 0 },
    transportOptions: { fetchOptions: { credentials: 'omit', referrerPolicy: 'no-referrer' } },
    defaultIntegrations: false, maxBreadcrumbs: 0, tracePropagationTargets: propagationTargets(location.origin),
    integrations: [
      globalHandlersIntegration(), linkedErrorsIntegration({ limit: 5 }), dedupeIntegration(),
      browserTracingIntegration({
        beforeStartSpan: options => ({ ...options, name: page() }),
        traceFetch: true, traceXHR: true, enableHTTPTimings: false,
        shouldCreateSpanForRequest: url => {
          try { const target = new URL(url, location.origin); return target.origin === location.origin && !!operation(target.pathname); }
          catch { return false; }
        },
        linkPreviousTrace: 'off', enableLongTask: false, enableLongAnimationFrame: false,
        ignoreResourceSpans: ['resource.script', 'resource.css', 'resource.img', 'resource.other', 'resource.link'],
      }),
    ],
    tracesSampleRate: benchmark ? 1 : 0.1,
    beforeSend: deferredSafeError(inventoryLoaded, page, release, location.origin),
    beforeSendSpan: span => safeSpan(span, page(), release, benchmark),
  });
  attachErrorHandler(app, { attachProps: false });
  // beforeSend waits for the inventory, so early frames keep their asset paths.
  replayPreInitErrors(early, captureException);
  // Resource entries include requests made long after the initial page-load trace has ended.
  if (!globalThis.PerformanceObserver?.supportedEntryTypes.includes('resource')) return;
  new PerformanceObserver(list => {
    for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
      if (entry.initiatorType !== 'audio') continue;
      const url = new URL(entry.name, location.origin);
      const name = url.origin === location.origin && operation(url.pathname);
      if (!name) continue;
      const start = (performance.timeOrigin + entry.startTime) / 1000;
      startInactiveSpan({
        name, op: 'ui.archive.request', parentSpan: null, startTime: start,
        attributes: { 'archive.page': page(), 'http.response.status_code': entry.responseStatus },
      }).end(start + entry.duration / 1000);
    }
  }).observe({ type: 'resource', buffered: true });
}
