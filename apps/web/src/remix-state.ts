/** An edit invalidates every request and preview, including an A → B → A edit. */
export class RemixRevision {
  private revision = 0;
  private controller?: AbortController;
  invalidate() {
    this.controller?.abort();
    this.controller = undefined;
    return ++this.revision;
  }
  request() {
    this.controller?.abort();
    this.controller = new AbortController();
    return { revision: this.revision, signal: this.controller.signal };
  }
  current(revision: number) {
    return this.revision === revision;
  }
}
/** A 429 or 503 the archive marked as temporary with a Retry-After delay. */
export class BusyError extends Error {
  readonly retryAfter: number;
  constructor(message: string, retryAfter: number) {
    super(message);
    this.retryAfter = retryAfter;
  }
}
/** The error for a failed response; BusyError only when the server named a delay. */
export function responseError(response: Response, message: string): Error {
  const delay = response.headers.get('Retry-After')?.trim() ?? '';
  if ((response.status === 429 || response.status === 503) && /^[0-9]{1,4}$/.test(delay))
    return new BusyError(message, Number(delay));
  return new Error(message);
}
export async function checkedResponse(response: Response) {
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      message = (await response.json()).error || message;
    } catch {
      /* Non-JSON proxy failures. */
    }
    throw responseError(response, message);
  }
  return response;
}
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
  });
}
/**
 * Repeat one request after the server's Retry-After while it reports itself busy.
 * Bounded: at most `retries` repeats, each wait capped, and an edit (abort) stops it.
 */
export async function retryWhenBusy<T>(
  attempt: () => Promise<T>,
  signal: AbortSignal,
  waiting: (seconds: number) => void,
  { retries = 2, maxDelay = 10, wait = pause } = {},
): Promise<T> {
  for (let tried = 0; ; tried++) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof BusyError) || tried >= retries || signal.aborted) throw error;
      const seconds = Math.min(Math.max(error.retryAfter, 1), maxDelay);
      waiting(seconds);
      await wait(seconds * 1000, signal);
    }
  }
}

/** A no-op has no replacement Blob; callers keep their current playable result. */
export async function generationResult(response: Response) {
  await checkedResponse(response);
  if (response.status === 204) return undefined;
  if (!response.headers.get('Content-Type')?.includes('audio/wav'))
    throw new Error('The archive did not return WAV audio.');
  const blob = await response.blob();
  if (blob.size < 44) throw new Error('The archive returned incomplete WAV audio.');
  const selection = response.headers.get('X-Mememelder-Selection') ?? '';
  if (selection.length > 8192)
    throw new Error('The archive returned an invalid selection.');
  // Capture the name with the completed WAV, never from later editor state.
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const filename = encoded
    ? decodeURIComponent(encoded)
    : /filename="([^"\r\n]+)"/i.exec(disposition)?.[1];
  if (!filename || /[\/\\\x00-\x1f\x7f]/.test(filename) || !filename.endsWith('.wav'))
    throw new Error('The archive returned an invalid WAV filename.');
  return { blob, selection, filename };
}
