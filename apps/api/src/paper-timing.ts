import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { getActiveSpan, startSpan } from '@sentry/node';

export const paperPhases = [
  'paper.request', 'paper.binding', 'paper.publication', 'paper.membership',
  'paper.manifest', 'paper.file.open', 'paper.page', 'paper.page.decode',
  'paper.hydration', 'paper.projection', 'paper.final_verify', 'paper.pdf.open', 'paper.contents',
] as const;
export const paperTimingFields = [
  'paper.event_loop_delay_max_ms', 'paper.event_loop_active_ms', 'paper.event_loop_idle_ms',
] as const;
export const paperFileKinds = ['binding.json', 'manifest.json', 'entry-pages.bin', 'page-index.bin', 'pages.bin', 'document.pdf', 'contents.json'] as const;

export function paperPhase<T>(name: typeof paperPhases[number], work: () => T, fileKind?: typeof paperFileKinds[number]): T {
  return startSpan({ name, op: 'screenplay.paper', onlyIfParent: true,
    ...(fileKind ? { attributes: { 'paper.file.kind': fileKind } } : {}),
  }, work);
}

/** Process event-loop activity overlaps other requests; it is not request CPU.
 * Allocate a delay monitor only for an already sampled request and always stop it. */
export function paperRequest<T>(work: () => Promise<T>): Promise<T> {
  return paperPhase('paper.request', async () => {
    const span = getActiveSpan();
    if (!span?.isRecording()) return work();
    const delay = monitorEventLoopDelay({ resolution: 20 });
    const started = performance.eventLoopUtilization();
    delay.enable();
    try { return await work(); }
    finally {
      delay.disable();
      const elapsed = performance.eventLoopUtilization(started);
      span.setAttribute('paper.event_loop_active_ms', elapsed.active);
      span.setAttribute('paper.event_loop_idle_ms', elapsed.idle);
      if (delay.count) span.setAttribute('paper.event_loop_delay_max_ms', delay.max / 1e6);
    }
  });
}
