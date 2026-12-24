import { getActiveSpan, getIsolationScope } from '@sentry/node';
import type { FastifyInstance } from 'fastify';
import { benchmarkContext } from './telemetry-benchmark.js';

export function installBenchmarkTelemetry(app: FastifyInstance): void {
  app.addHook('onRequest', async request => {
    const benchmark = benchmarkContext(request.headers['x-tf2-perf-run'], request.headers['x-tf2-perf-stage'], process.env.SENTRY_BENCHMARK_RUN);
    if (!benchmark) return;
    const scope = getIsolationScope();
    scope.setTag('benchmark.run', benchmark.run);
    scope.setTag('benchmark.stage', benchmark.stage);
    const span = getActiveSpan();
    span?.setAttribute('benchmark.run', benchmark.run);
    span?.setAttribute('benchmark.stage', benchmark.stage);
  });
}
