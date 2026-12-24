// The session list's Watch link. The API decides
// everything: `watch_link` on the list (DEMO_WATCH_LINK, off by default), and
// `watchable` with `demo_url` on each row (the demo's object is public). The
// viewer at /watch/ fetches the public object itself; the URL is either a
// same-origin path or an https origin, whichever the deployment configures.
const DEMO_ID = /^[a-f0-9]{64}$/;
const SAME_ORIGIN = /^\/(?!\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/([a-f0-9]{64})\.dem$/;
const HTTPS = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~-]+)*\/([a-f0-9]{64})\.dem$/;

type Row = { demo_id: string; demo_url?: unknown };

/** The viewer URL for one row, or undefined unless its demo_url is a well-formed URL of that same demo. */
export function watchHref(row: Row): string | undefined {
  if (!DEMO_ID.test(row.demo_id) || typeof row.demo_url !== 'string') return undefined;
  const match = SAME_ORIGIN.exec(row.demo_url) ?? HTTPS.exec(row.demo_url);
  if (!match || match[1] !== row.demo_id || row.demo_url.split('/').some((part) => part === '..' || part === '.')) return undefined;
  return `/watch/?demoUrl=${encodeURIComponent(row.demo_url)}`;
}

/** Whether a row shows the link: the list enables it, the row is watchable and its URL is well formed. */
export function showsWatch(list: { watch_link?: unknown }, row: Row & { watchable?: unknown }): boolean {
  return list.watch_link === true && row.watchable === true && watchHref(row) !== undefined;
}

// The operator's DEMO_WATCH_LINK switch for every Watch surface, as the deployed
// API already serves it: `watch_link` on `GET /api/sessions`. The session list
// records each response it loads; the screenplay's Watch toggle asks here and, when
// nothing has recorded it yet (a link straight to a screenplay), makes one bare
// `GET /api/sessions` per page load (concurrent callers share it; the route takes no
// extra parameters). Only a successful answer is kept: a failed request, a non-JSON
// body or a missing or non-boolean field reads as off and is asked again next time.
// A kept answer lasts until a reload or the session list's next load.
type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'json'>>;
const switches = new Map<string, boolean>();
const pending = new Map<string, Promise<boolean>>();

/** Record `watch_link` from a session-list response; anything but a boolean is not recorded. */
export function noteWatchLink(apiBase: string, list: { watch_link?: unknown }): void {
  if (typeof list.watch_link === 'boolean') switches.set(apiBase, list.watch_link);
}

/** Whether the operator's switch is on; false when off, unknown or unreadable (fail closed). */
export function watchLinkEnabled(apiBase: string, fetchImpl: FetchLike = fetch): Promise<boolean> {
  const known = switches.get(apiBase);
  if (known !== undefined) return Promise.resolve(known);
  let request = pending.get(apiBase);
  if (!request) {
    // Not tied to any caller's AbortSignal: one caller leaving must not fail the others.
    request = fetchImpl(`${apiBase}/api/sessions`, { cache: 'no-store' })
      .then(response => response.ok ? response.json() : undefined)
      .then((body: unknown) => {
        const value = body && typeof body === 'object' ? (body as { watch_link?: unknown }).watch_link : undefined;
        if (typeof value === 'boolean' && !switches.has(apiBase)) switches.set(apiBase, value);
        return switches.get(apiBase) === true;
      }, () => false)
      .finally(() => { pending.delete(apiBase); });
    pending.set(apiBase, request);
  }
  return request;
}

/** Tests only: forget every recorded switch. */
export function resetWatchLink(): void { switches.clear(); pending.clear(); }
