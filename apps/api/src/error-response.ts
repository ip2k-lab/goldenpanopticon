/** Public status and body for an unhandled route error. */
export type PublicError = { status: number; error: string; retryAfter?: number };

// PostgreSQL cancelled the statement (statement_timeout) or the server is
// shedding connections. Both are transient overload, not a broken request.
const overloaded = new Set(['57014', '53300', '57P03']);

export function publicError(err: unknown): PublicError {
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number') {
    // Media errors carry fixed public text and a retry hint, never identifiers.
    const { expose, retryAfter } = err as { expose?: unknown; retryAfter?: unknown };
    return {
      status,
      error: status >= 500 && expose !== true ? 'Request failed' : (err as Error).message,
      ...(typeof retryAfter === 'number' ? { retryAfter } : {}),
    };
  }
  if (overloaded.has(String((err as { code?: unknown }).code)))
    return { status: 503, error: 'The archive is busy. Try again in a few seconds.', retryAfter: 5 };
  return { status: 500, error: 'Request failed' };
}

/** One journal line per server failure: route pattern and error class only, never request data. */
export function serverErrorLine(method: string, route: string | undefined, result: PublicError, err: unknown) {
  const code = (err as { code?: unknown }).code;
  return JSON.stringify({
    event: 'request_failed', method, route: route ?? 'unmatched', status: result.status,
    error: (err as Error)?.name ?? typeof err, ...(typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { sqlstate: code } : {}),
  });
}
