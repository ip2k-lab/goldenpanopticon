import type { TranscriptFilters } from './transcript-state';
export type TranscriptRouteFilters = TranscriptFilters;
export type ArchiveRoute =
  | { kind: 'home' }
  | { kind: 'archive' }
  | { kind: 'players' }
  | { kind: 'mememelder' }
  | { kind: 'words'; speakerId: string }
  | { kind: 'speaker'; speakerId: string; demoId?: string }
  | { kind: 'transcript'; filters: TranscriptRouteFilters }
  | { kind: 'invalid' };
/** Sessions and Lines share a homepage and the session directory's signed scope. */
export function isHomeHash(hash: string): boolean {
  return !hash || /^(#sessions|#lines)(\?|$)/.test(hash) || hash === '#screenplay';
}
export function homeParams(hash: string): URLSearchParams {
  return new URLSearchParams(isHomeHash(hash) ? hash.split('?')[1] : '');
}
export function homeHref(section: 'sessions' | 'lines', params: URLSearchParams): string {
  const query = params.toString();
  return '#' + section + (query ? '?' + query : '');
}
const transcriptKeys = ['demoId', 'day', 'steamId', 'token', 'cursor'] as const;
export function readRoute(hash: string, search = ''): ArchiveRoute {
  const params = new URLSearchParams(search);
  if ((!!hash && isHomeHash(hash)) || (!hash && !['q', 'speaker', 'steamId', 'map', 'demoId', 'from', 'to', 'roundFrom', 'roundTo'].some(key => params.has(key)))) return { kind: 'home' };
  if (hash === '#players') return { kind: 'players' };
  if (hash === '#mememelder' || hash === '#remix') return { kind: 'mememelder' };
  if (hash.startsWith('#words/')) {
    const speakerId = hash.slice(7);
    return /^\d{17}$/.test(speakerId) ? { kind: 'words', speakerId } : { kind: 'invalid' };
  }
  if (hash.startsWith('#speaker/')) {
    const [speakerId = '', query = ''] = hash.slice(9).split('?', 2);
    if (!/^[0-9]{17}$/.test(speakerId)) return { kind: 'invalid' };
    const demoId = new URLSearchParams(query).get('demoId');
    if (demoId === null) return { kind: 'speaker', speakerId };
    return demoId.length >= 1 && demoId.length <= 200 ? { kind: 'speaker', speakerId, demoId } : { kind: 'invalid' };
  }
  if (hash === '#transcript' || hash.startsWith('#transcript?')) {
    const params = new URLSearchParams(hash.split('?')[1] ?? '');
    const filters: TranscriptRouteFilters = {};
    for (const key of transcriptKeys) {
      const value = params.get(key);
      if (value) filters[key] = value;
    }
    const featured = params.get('highlightSteamId');
    if (filters.demoId && featured && /^\d{17}$/.test(featured)) filters.highlightSteamId = featured;
    const clip = params.get('clipId'), view = params.get('view');
    if (clip && /^[A-Za-z0-9_-]{1,200}$/.test(clip)) filters.clipId = clip;
    if (view === 'screenplay' || view === 'table') filters.view = view;
    if (!filters.demoId && !filters.day && !filters.steamId) return { kind: 'invalid' };
    return { kind: 'transcript', filters };
  }
  return { kind: 'archive' };
}
export function speakerSidesHref(speakerId: string, demoId: string): string {
  return '#speaker/' + speakerId + '?' + new URLSearchParams({ demoId });
}
