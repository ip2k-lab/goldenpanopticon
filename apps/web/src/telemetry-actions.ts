import { startInactiveSpan, withActiveSpan } from '@sentry/vue';

// Authored names only: never selections, transcripts, filenames or identifiers.
export type ArchiveAction = 'screenplay.pdf' | 'screenplay.csv' | 'cart.zip' | 'remix.generate';
export async function traceArchiveAction<T>(name: ArchiveAction, work: (request: typeof fetch) => Promise<T>): Promise<T> {
  const span = startInactiveSpan({ name, op: 'ui.archive.action' });
  // Browser SDK async scopes are shared. Activate only for the synchronous fetch
  // invocation, never for its pending Promise; unrelated work keeps its own parent.
  const request: typeof fetch = (input, init) => {
    let result!: Promise<Response>;
    withActiveSpan(span, () => { result = fetch(input, init); });
    return result;
  };
  try { return await work(request); }
  catch (error) { span.setStatus({ code: 2 }); throw error; }
  finally { span.end(); }
}
