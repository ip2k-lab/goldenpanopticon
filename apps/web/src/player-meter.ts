/** Five-step meter: 0 bars for nobody, 5 bars above 80% of the scale. */
export function meterBars(value: number | null | undefined, scale: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || scale == null || !Number.isFinite(scale) || scale <= 0) return null;
  if (value <= 0) return 0;
  return Math.min(5, Math.ceil((5 * value) / scale));
}
export type MeterLevel = 'low' | 'mid' | 'high';
/** 0-2 bars red, 3 yellow, 4-5 green. */
export function meterLevel(bars: number | null): MeterLevel {
  return bars === null || bars <= 2 ? 'low' : bars === 3 ? 'mid' : 'high';
}
