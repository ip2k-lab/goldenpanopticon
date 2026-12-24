import { ScreenplayAuthorityError } from './screenplay-export.ts';
/** Credits are authorized by the same signed token and snapshot as the dialogue. */
export type CastMember = { steam_id: string; name: string; classes: string[]; has_voice?: boolean; avatar_available?: boolean };

export function castSections(cast: CastMember[]) {
  return [
    { heading: '', members: cast.filter(member => member.has_voice !== false) },
    { heading: 'NON-SPEAKING ROLES', members: cast.filter(member => member.has_voice === false) },
  ].filter(section => section.members.length);
}

export type ScreenplayCredits = {
  snapshot: string;
  demo_id: string;
  map: string | null;
  recorded_at: string | null;
  cast: CastMember[];
  order_by: string;
};

/** A missing hint is a legacy/unknown server: retain best-effort live requests. */
export function castAvatarIds(cast: CastMember[]): string[] {
  return cast.filter(member => member.avatar_available !== false).map(member => member.steam_id);
}

const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
  'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** English month, browser-local calendar and 00–23 clock; map spelling is verbatim. */
export function screenplayTitle(credits: ScreenplayCredits): string {
  const date = credits.recorded_at ? new Date(credits.recorded_at) : undefined;
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = date && Number.isFinite(date.valueOf())
    ? `${pad(date.getDate())} ${months[date.getMonth()]} ${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    : 'RECORDING TIME UNKNOWN';
  return `${credits.map ?? 'MAP UNKNOWN'}\n${time}`;
}

/** Fixed-width "DD MMM YYYY HH:MM" in an explicit IANA zone (the API's
 * demoPaperClock title). Paper is laid out in UTC; the server and the browser
 * substitute the viewer's zone in place without moving any other text. */
export function sessionClock(recordedAt: string | null | undefined, timeZone: string): string {
  const date = recordedAt ? new Date(recordedAt) : undefined;
  if (!date || !Number.isFinite(date.valueOf())) return 'RECORDING TIME UNKNOWN';
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${fields.day} ${months[Number(fields.month) - 1]} ${fields.year} ${fields.hour}:${fields.minute}`;
}

function isCredits(value: unknown): value is ScreenplayCredits {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.snapshot === 'string' && typeof v.demo_id === 'string' &&
    (v.map === null || typeof v.map === 'string') &&
    (v.recorded_at === null || typeof v.recorded_at === 'string') &&
    typeof v.order_by === 'string' && Array.isArray(v.cast) && v.cast.every(person =>
      person && typeof person === 'object' && typeof person.steam_id === 'string' &&
      (person.has_voice === undefined || typeof person.has_voice === 'boolean') &&
      (person.avatar_available === undefined || typeof person.avatar_available === 'boolean') &&
      typeof person.name === 'string' && Array.isArray(person.classes) &&
      person.classes.every((name: unknown) => typeof name === 'string'));
}

export async function fetchScreenplayCredits(
  token: string, snapshot: string, apiBase: string, signal: AbortSignal, request: typeof fetch = fetch,
): Promise<ScreenplayCredits> {
  signal.throwIfAborted();
  const response = await request(`${apiBase}/api/screenplay/credits?${new URLSearchParams({ token })}`, { signal, cache: 'no-store' });
  if (response.status === 409 || response.status === 410) throw new ScreenplayAuthorityError('Reload this screenplay.');
  if (!response.ok) throw new Error('Could not load screenplay credits.');
  const value: unknown = await response.json();
  signal.throwIfAborted();
  if (!isCredits(value) || value.snapshot !== snapshot) throw new Error('Could not load screenplay credits.');
  return value;
}
