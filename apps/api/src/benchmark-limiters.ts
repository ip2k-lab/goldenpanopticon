/** Administrative, process-only switch for finite capacity measurements. */
export function benchmarkLimitersDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TF2_BENCHMARK_DISABLE_LIMITERS === '1';
}
