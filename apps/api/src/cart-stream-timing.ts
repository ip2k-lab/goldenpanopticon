import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// Each boundary closes the preceding interval. Sums are elapsed wall time.
export const cartStreamTimingFields = [
  'cart.zip.authorization_ms', 'cart.zip.media_read_ms', 'cart.zip.wav_entry_ms',
  'cart.zip.metadata_entry_ms', 'cart.zip.finalize_ms',
  'cart.zip.event_loop_active_ms', 'cart.zip.event_loop_idle_ms',
  'cart.zip.event_loop_delay_mean_ms', 'cart.zip.event_loop_delay_max_ms',
] as const;
type Field = typeof cartStreamTimingFields[number];

// Created only for a sampled archive span. Loop statistics describe all work in
// this process during the ZIP window, not CPU attributable to this request.
export function cartStreamTiming(now: () => number = () => performance.now(), diagnose = false) {
  const totals: Partial<Record<Field, number>> = {};
  let last = now();
  const loopStart = diagnose ? performance.eventLoopUtilization() : undefined;
  const delay = diagnose ? monitorEventLoopDelay({ resolution: 20 }) : undefined;
  delay?.enable();
  let finished = false;
  return {
    finishPhase(field: Field) {
      const end = now();
      totals[field] = (totals[field] ?? 0) + end - last;
      last = end;
    },
    finishDiagnostics() {
      if (finished) return;
      finished = true;
      delay?.disable();
      if (!loopStart || !delay) return;
      const loop = performance.eventLoopUtilization(loopStart);
      totals['cart.zip.event_loop_active_ms'] = loop.active;
      totals['cart.zip.event_loop_idle_ms'] = loop.idle;
      if (Number.isFinite(delay.mean)) totals['cart.zip.event_loop_delay_mean_ms'] = delay.mean / 1e6;
      totals['cart.zip.event_loop_delay_max_ms'] = delay.max / 1e6;
    },
    totals,
  };
}
