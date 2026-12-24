import { fastifyIntegration, httpServerIntegration, httpServerSpansIntegration, postgresIntegration, getIsolationScope, makeNodeTransport,
  onUncaughtExceptionIntegration, onUnhandledRejectionIntegration, linkedErrorsIntegration, type NodeOptions } from '@sentry/node';
import { minimalServerSpan, requestOperation, safeServerError, safeServerSpan } from './telemetry-policy.js';
import { benchmarkContext, benchmarkRun } from './telemetry-benchmark.js';
import { guardedTransport, type GuardPolicy } from './telemetry-envelope.js';
import { safeServerLog } from './telemetry-log.js';

type Integration = Extract<NonNullable<NodeOptions['integrations']>, unknown[]>[number];
/** Trace-lifecycle profiling: the integration (loaded by the preload) and the SDK's once-per-process session rate. */
export type ServerProfiling = { integration: Integration; sessionSampleRate: number };

/**
 * `SENTRY_PROFILE_SESSION_SAMPLE_RATE`: the chance, decided once when the process
 * starts, that this API process profiles every sampled trace until it exits. The
 * SDK has no per-trace profile rate. Unset or invalid means 0 (off): the measured
 * cost of a profiling process at the production trace rate, +6.4% CPU per request
 * and +37 MB RSS, is over the T5 budget.
 */
export function profileSessionRate(value: unknown): number {
  return typeof value === 'string' && PROFILE_RATE.test(value) ? Number(value) : 0;
}
const PROFILE_RATE = /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/;
/** Set but not a valid rate: profiling stays off, and the preload says so once (never echoing the value). */
export function profileRateInvalid(value: unknown): boolean {
  return typeof value === 'string' && value !== '' && !PROFILE_RATE.test(value);
}

/** What the transport guard needs: the configured DSN, the release, the shipped files and the trusted benchmark run. */
export function serverGuardPolicy(dsn: string, release: string, root: string, files: ReadonlySet<string>): GuardPolicy {
  return { dsn, release, sourceRoot: root, files, benchmarkRun: benchmarkRun(process.env.SENTRY_BENCHMARK_RUN) };
}

export function serverTelemetryOptions(dsn: string, release: string, root: string, files: ReadonlySet<string>, profiling?: ServerProfiling): NodeOptions {
  return {
    dsn, release, environment: 'production', sendClientReports: false,
    // Every envelope, including profile chunks and logs, is rebuilt before the tunnel transport sends it.
    transport: guardedTransport(makeNodeTransport, serverGuardPolicy(dsn, release, root, files)),
    defaultIntegrations: false, maxBreadcrumbs: 0, tracePropagationTargets: [],
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      graphQL: { document: false, variables: false }, genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false },
      databaseQueryData: false, queues: false, stackFrameVariables: false, frameContextLines: 0 },
    integrations: [httpServerIntegration({ sessions: false, maxRequestBodySize: 'none', ignoreRequestBody: () => true }),
      httpServerSpansIntegration({ ignoreIncomingRequests: url => !requestOperation(url) }),
      fastifyIntegration(), postgresIntegration({ ignoreConnectSpans: false }), linkedErrorsIntegration({ limit: 5 }), onUncaughtExceptionIntegration(), onUnhandledRejectionIntegration(),
      ...(profiling ? [profiling.integration] : [])],
    ...(profiling ? { profileLifecycle: 'trace' as const, profileSessionSampleRate: profiling.sessionSampleRate } : {}),
    tracesSampleRate: benchmarkRun(process.env.SENTRY_BENCHMARK_RUN) ? 1 : 0.1,
    // Logs are captured only through opsLog (telemetry-log.ts); no console or logging integration is installed.
    beforeSendLog: log => safeServerLog(log, release),
    beforeSend: (event, hint) => safeServerError(event, release, root, files, hint.originalException),
    // The SDK sends the raw span if this throws or returns nothing, so it does neither; the transport guard rebuilds spans again.
    beforeSendSpan: span => {
      try {
        const tags = getIsolationScope().getScopeData().tags;
        return safeServerSpan(span, release, benchmarkContext(tags['benchmark.run'], tags['benchmark.stage'], process.env.SENTRY_BENCHMARK_RUN));
      } catch { return minimalServerSpan(span, release); }
    },
  };
}
