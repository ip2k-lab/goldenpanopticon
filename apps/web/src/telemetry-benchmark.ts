import { benchmarkContext, type BenchmarkContext } from '../../api/src/telemetry-benchmark.ts';
import { requestOperation as operation } from '../../api/src/telemetry-routes.ts';

declare global { interface Window { __TF2_PERF__?: unknown } }
export function browserBenchmark(trustedRun: unknown): BenchmarkContext | undefined {
  const raw = window.__TF2_PERF__;
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, unknown>;
  return benchmarkContext(value.run, value.stage, trustedRun);
}

// Use native fetch/cache unchanged. Headers are restricted to authored same-origin
// API operations, never media, static resources or third-party requests.
export function installBenchmarkFetch(benchmark: BenchmarkContext): void {
  const original = window.fetch;
  window.fetch = function(input, init) {
    let url: URL;
    try { url = new URL(input instanceof Request ? input.url : String(input), location.href); }
    catch { return original.call(this, input, init); }
    if (url.origin !== location.origin || !operation(url.pathname)) return original.call(this, input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('X-TF2-Perf-Run', benchmark.run);
    headers.set('X-TF2-Perf-Stage', String(benchmark.stage));
    return original.call(this, input, { ...init, headers });
  };
}
