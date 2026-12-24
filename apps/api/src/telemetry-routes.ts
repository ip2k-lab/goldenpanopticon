// Shared by Node and Vite: one authored catalog for labels and trace-header eligibility.
// Static assets, avatars, health checks and unknown paths are deliberately absent.
const routes: Array<[string, string]> = [
  ['/api/players', 'List players'], ['/api/sessions', 'List sessions'],
  ['/api/search', 'Search recordings'], ['/api/search/suggest', 'Suggest search'],
  ['/api/cloud', 'Browse word cloud'], ['/api/(?:screenplay|transcript)', 'Read transcript'],
  ['/api/screenplay/paper', 'Read physical screenplay'], ['/api/screenplay/paper[.]pdf', 'Download screenplay PDF'],
  ['/api/screenplay/credits', 'Load transcript credits'], ['/api/screenplay/validate', 'Validate transcript'],
  ['/api/mememelder', 'Generate remix'],
  ['/api/mememelder/speakers', 'Find remix speakers'],
  ['/api/mememelder/check', 'Check remix words'],
  ['/api/mememelder/(?:vocabulary|occurrences|complete)', 'Look up remix words'],
  ['/api/phrases/suggest', 'Look up remix words'],
  ['/api/transcript/selection', 'Render selection'],
  ['/api/cart/witness', 'Validate pack policy'], ['/api/(?:cart/export|export|export-form)', 'Download pack'],
  ['/api/(?:cart/)?clips/[^/?#]+/audio', 'Load recording'],
  ['/api/speakers/[^/?#]+(?:/(?:occurrences|voice|words))?', 'Browse speaker'],
];
const patterns = routes.map(([pattern, label]) => [new RegExp('^' + pattern + '$'), label] as const);
export const telemetryOperationNames = routes.map(([, label]) => label);
export function requestOperation(url: unknown): string | undefined {
  if (typeof url !== 'string') return;
  try { return patterns.find(([pattern]) => pattern.test(new URL(url, 'https://invalid.test').pathname))?.[1]; }
  catch { return; }
}
export function propagationTargets(origin: string): RegExp[] {
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const paths = '(?:' + routes.map(([pattern]) => pattern).join('|') + ')(?:[?#].*)?$';
  return [new RegExp('^' + escaped + paths), new RegExp('^' + paths)];
}
