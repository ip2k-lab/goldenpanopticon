import type { ScreenplayEntry } from './screenplay-state';

function mapSlug(map: string): string {
  return map.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48).replace(/_+$/, '');
}

export function transcriptFilename(entries: ScreenplayEntry[], format: 'pdf' | 'csv',
  session?: { map: string | null; recorded_at: string | null }): string {
  const maps = new Set<string>();
  let start = Infinity;
  for (const entry of entries) {
    const row = entry.type === 'voice' ? entry.line : entry.type === 'event' ? entry.event : entry.chat;
    const map = mapSlug(row.map || '');
    if (map) maps.add(map);
    if (row.recorded_at) {
      const instant = Date.parse(row.recorded_at);
      if (Number.isFinite(instant)) start = Math.min(start, instant);
    }
  }

  // Day transcripts and actor sides can span multiple maps. Bound the basename
  // for portable downloads while retaining real map names in these scopes.
  const signedMap = mapSlug(session?.map ?? '');
  const names = signedMap ? [signedMap] : [...maps].sort();
  const signedStart = Date.parse(session?.recorded_at ?? '');
  if (Number.isFinite(signedStart)) start = signedStart;
  const map = names.slice(0, 3).join('_') || 'unknown_map';
  const overflow = names.length > 3 ? `_and_${names.length - 3}_more_maps` : '';
  let stamp = 'unknown_datetime';
  if (Number.isFinite(start)) {
    const d = new Date(start);
    stamp = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]
      .map(n => String(n).padStart(2, '0')).join('_');
  }
  return `${map}${overflow}_${stamp}-${format === 'pdf' ? 'screenplay.pdf' : 'transcript.csv'}`;
}
