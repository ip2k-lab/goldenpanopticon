/**
 * Uncaught errors and rejections before telemetry starts. `main.ts` imports this
 * module first, so it listens before the app's own modules evaluate (a throw that
 * aborts that import graph is held but never sent: mount and telemetry never run).
 * Vue component errors are not window events and are not held. The SDK loads later,
 * only when `/telemetry.json` enables it. Only `Error` objects are held, at most
 * `PRE_INIT_LIMIT`, and nothing is read from them here: `startTelemetry` replays
 * them through `captureException`, so `beforeSend` (`safeError`) rebuilds them
 * like any other error. Listening stops when telemetry takes the buffer, when
 * startup settles without telemetry, or after `PRE_INIT_MS`.
 */
/** The SDK's own global-handler mechanism names, so early errors are reported like later ones. */
export type PreInitError = { error: Error; mechanism: 'auto.browser.global_handlers.onerror' | 'auto.browser.global_handlers.onunhandledrejection' };
export const PRE_INIT_LIMIT = 10;
export const PRE_INIT_MS = 10_000;

const pending: PreInitError[] = [];
let listening = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function hold(error: unknown, mechanism: PreInitError['mechanism']) {
  if (listening && error instanceof Error && pending.length < PRE_INIT_LIMIT) pending.push({ error, mechanism });
}
const onError = (event: Event) => hold((event as ErrorEvent).error, 'auto.browser.global_handlers.onerror');
const onRejection = (event: Event) => hold((event as PromiseRejectionEvent).reason, 'auto.browser.global_handlers.onunhandledrejection');

function detach() {
  if (!listening) return;
  listening = false;
  clearTimeout(timer);
  globalThis.removeEventListener('error', onError);
  globalThis.removeEventListener('unhandledrejection', onRejection);
}
/** Stop listening and hand over what was held; the SDK's own handlers take over from here. */
export function takePreInitErrors(): PreInitError[] {
  detach();
  return pending.splice(0);
}
/** Stop listening and forget what was held. */
export function dropPreInitErrors() {
  detach();
  pending.length = 0;
}
/** Report held errors as unhandled, the way the SDK's global handlers would have. */
export function replayPreInitErrors(errors: readonly PreInitError[],
  capture: (error: Error, hint: { mechanism: { type: PreInitError['mechanism']; handled: false } }) => unknown) {
  for (const { error, mechanism } of errors) capture(error, { mechanism: { type: mechanism, handled: false } });
}

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('error', onError);
  globalThis.addEventListener('unhandledrejection', onRejection);
  listening = true;
  timer = setTimeout(dropPreInitErrors, PRE_INIT_MS);
}
