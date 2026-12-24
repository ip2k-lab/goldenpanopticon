// The broker's Sentry options. Loaded by instrument.js only when Sentry is configured.
import {
  captureException, close, httpServerIntegration, httpServerSpansIntegration, init, linkedErrorsIntegration,
  onUncaughtExceptionIntegration, onUnhandledRejectionIntegration, type NodeOptions,
} from '@sentry/node';
import { safeBrokerError, safeBrokerSpan, type TelemetryMode } from './broker-telemetry-policy.js';
import { installTelemetryHooks } from './telemetry-hooks.js';

/** Every data-collection key off: the broker sends only what the policy rebuilds. */
export function dataCollectionOff(): NonNullable<NodeOptions['dataCollection']> {
  return {
    userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
    graphQL: { document: false, variables: false }, genAI: { inputs: false, outputs: false }, mcp: { inputs: false, outputs: false },
    databaseQueryData: false, queues: false, stackFrameVariables: false, frameContextLines: 0,
  };
}

export function brokerTelemetryOptions(dsn: string, release: string, tunnel: string, mode: TelemetryMode,
  root: string, files: ReadonlySet<string>): NodeOptions {
  return {
    dsn, release, tunnel, environment: 'production', sendClientReports: false,
    // No default integrations: in particular no outgoing-HTTP instrumentation, so the
    // store requests carry no trace headers and never become spans or breadcrumbs.
    defaultIntegrations: false, maxBreadcrumbs: 0, tracePropagationTargets: [],
    // No load-time rewriting of the store client (@smithy/*, @aws-sdk/*) or anything
    // else: no integration here subscribes to those channels, so it is pure cost.
    enableRuntimeChannelInjection: false,
    dataCollection: dataCollectionOff(),
    integrations: [
      ...(mode === 'serve'
        ? [httpServerIntegration({ sessions: false, maxRequestBodySize: 'none', ignoreRequestBody: () => true }), httpServerSpansIntegration()]
        : []),
      // 'strict' keeps Node's own behaviour: a stray rejection is reported, flushed and
      // exits 1, so systemd restarts serve and the inventory oneshot fails. The SDK's
      // default 'warn' would log it and keep the process running.
      linkedErrorsIntegration({ limit: 5 }), onUncaughtExceptionIntegration(), onUnhandledRejectionIntegration({ mode: 'strict' }),
    ],
    // The inventory lists the whole bucket: no spans at all there.
    tracesSampleRate: mode === 'serve' ? 0.05 : 0,
    beforeSend: (event, hint) => safeBrokerError(event, hint, release, mode, root, files),
    beforeSendSpan: (span) => safeBrokerSpan(span, release),
  };
}

export function startBrokerTelemetry(options: NodeOptions) {
  init(options);
  installTelemetryHooks({ capture: (error) => { captureException(error); }, close: () => close(2000) });
}
