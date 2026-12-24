// The two calls main.js makes into telemetry. instrument.js installs them only
// when Sentry is configured; otherwise both are no-ops and main.js never loads
// the SDK.
type Hooks = { capture(error: unknown): void; close(): Promise<unknown> };

let hooks: Hooks | undefined;
let closing: Promise<void> | undefined;

export function installTelemetryHooks(value: Hooks) {
  hooks = value;
}

/** Report a failure that main.js handles itself (it sets exitCode, so no global handler sees it). */
export function reportFailure(error: unknown) {
  try {
    hooks?.capture(error);
  } catch {
    // Telemetry never changes how the broker fails.
  }
}

/** Flush and stop telemetry once, however many exit paths ask. Bounded by the SDK's close timeout. */
export function closeTelemetry(): Promise<void> {
  closing ??= hooks ? hooks.close().then(() => undefined, () => undefined) : Promise.resolve();
  return closing;
}
