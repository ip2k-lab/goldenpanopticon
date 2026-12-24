// Operator-selected diagnostic window; request values alone never authorize tags.
export type BenchmarkContext = { run: string; stage: number };
export function benchmarkStage(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^[1-9]\d{0,4}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) &&
    ([10, 20, 40, 75, 100].includes(n) || (n > 100 && n <= 10000 && n % 25 === 0)) ? n : undefined;
}
export function benchmarkRun(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(value) ? value : undefined;
}
export function benchmarkContext(run: unknown, stage: unknown, trustedRun: unknown): BenchmarkContext | undefined {
  const expected = benchmarkRun(trustedRun), acceptedStage = benchmarkStage(stage);
  return expected && run === expected && acceptedStage !== undefined ? { run: expected, stage: acceptedStage } : undefined;
}
