/** Browser locale and timezone are intentional defaults. Never use this for wire values. */
const compact = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  second: '2-digit', timeZoneName: 'short',
});
const detailed = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'full', timeStyle: 'long',
});
export function utcInstant(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}
export function localTimestamp(value: string | null | undefined): string {
  const utc = utcInstant(value);
  return utc ? compact.format(new Date(utc)) : 'Recording time unknown';
}
export function localTimestampTitle(value: string | null | undefined): string {
  const utc = utcInstant(value);
  return utc ? detailed.format(new Date(utc)) : 'Recording time unknown';
}
/** Local calendar arithmetic, never a fixed 24-hour increment (DST days vary). */
export function localDateBoundary(day: string, nextDay = false): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new RangeError('Invalid date');
  const [year, month, date] = day.split('-').map(Number);
  const local = new Date(0);
  local.setFullYear(year!, month! - 1, date!);
  local.setHours(0, 0, 0, 0);
  if (local.getFullYear() !== year || local.getMonth() !== month! - 1 || local.getDate() !== date) throw new RangeError('Invalid date');
  if (nextDay) local.setDate(local.getDate() + 1);
  return local.toISOString();
}
export function localDateInput(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const utc = utcInstant(value);
  if (!utc) return '';
  const d = new Date(utc);
  return `${d.getFullYear().toString().padStart(4, '0')}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
/** Archive day IDs remain UTC buckets; describe both local endpoints, end exclusive. */
export function archiveDayBounds(day: string): { start: string; end: string } | undefined {
  const start = utcInstant(day + 'T00:00:00Z');
  if (!start || start.slice(0, 10) !== day) return undefined;
  const end = new Date(Date.parse(start) + 86400000).toISOString();
  return { start, end };
}
export function archiveDayInterval(day: string): string {
  const bounds = archiveDayBounds(day);
  return bounds ? `${localTimestamp(bounds.start)} – ${localTimestamp(bounds.end)} (end exclusive)` : 'Archive interval unknown';
}
/** Legacy session directory dates are inclusive UTC days. Search uses exclusive instants. */
export function searchDateParams(submitted: URLSearchParams, legacyInclusiveEnd = false): URLSearchParams {
  const p = new URLSearchParams(submitted);
  for (const key of ['from', 'to']) {
    const value = p.get(key);
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) continue;
    // Existing bookmarked date-only scopes retain their original UTC meaning.
    const d = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(d.valueOf())) continue;
    if (key === 'to' && legacyInclusiveEnd) d.setUTCDate(d.getUTCDate() + 1);
    p.set(key, d.toISOString());
  }
  return p;
}
