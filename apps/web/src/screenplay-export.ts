import { entriesFor } from "./screenplay-state.ts";
import type { ScreenplayEntry, ScreenplayPage } from "./screenplay-state.ts";

export type ExportSource = { token: string; snapshot: string; showEvents: boolean };
export class TransientScreenplayError extends Error {}
export class ScreenplayAuthorityError extends Error {}
const unavailable = "Couldn’t download this screenplay. Reload the transcript and try again.";

/** Start at the first page even when the reader is at a cursor or located clip.
 * The signed token alone carries the original scope, sides mode and snapshot.
 * Never retry without it: that could silently switch snapshots or policies. */
export async function readExportPage(source: ExportSource, apiBase: string, signal: AbortSignal,
  cursor?: string, fetcher: typeof fetch = fetch, limit: 100 | 250 = 250): Promise<ScreenplayPage> {
  signal.throwIfAborted();
  const params = new URLSearchParams({ token: source.token, limit: String(limit), showEvents: source.showEvents ? "1" : "0" });
  if (cursor) params.set("cursor", cursor);
  let response: Response;
  try {
    response = await fetcher(apiBase + "/api/screenplay?" + params, { signal, cache: "no-store" });
    // A bounded batch can exceed the server's word/text/wire budget. Retry only
    // that size failure, retaining the exact signed scope and cursor.
    if (response.status === 413 && limit === 250) {
      signal.throwIfAborted();
      params.set("limit", "100");
      response = await fetcher(apiBase + "/api/screenplay?" + params, { signal, cache: "no-store" });
    }
  }
  catch (error) { signal.throwIfAborted(); if (error instanceof TypeError) throw new TransientScreenplayError(unavailable); throw error; }
  // Do not expose server errors, signed tokens or withdrawn identities in UI.
  if (!response.ok) {
    if (response.status === 403 || response.status === 409 || response.status === 410) throw new ScreenplayAuthorityError(unavailable);
    if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TransientScreenplayError(unavailable);
    throw new Error(unavailable);
  }
  let page: ScreenplayPage;
  try { page = await response.json(); }
  catch (error) { signal.throwIfAborted(); if (error instanceof TypeError) throw new TransientScreenplayError(unavailable); throw error; }
  signal.throwIfAborted();
  if (page.snapshot !== source.snapshot || page.token !== source.token) throw new ScreenplayAuthorityError(unavailable);
  if (!Array.isArray(page.lines) ||
      (page.entries !== undefined && !Array.isArray(page.entries)) ||
      (page.next !== null && typeof page.next !== "string")) throw new Error(unavailable);
  return page;
}

/** Recheck signed authority after formatting without rereading transcript entries. */
export async function validateScreenplay(source: ExportSource & { publicationId?: string }, apiBase: string, signal: AbortSignal,
  fetcher: typeof fetch = fetch): Promise<void> {
  signal.throwIfAborted();
  const params = new URLSearchParams({ token: source.token });
  if (source.publicationId) params.set('publicationId', source.publicationId);
  const response = await fetcher(apiBase + '/api/screenplay/validate?' + params,
    { signal, cache: 'no-store' });
  if (!response.ok) {
    if (response.status === 403 || response.status === 409 || response.status === 410) throw new ScreenplayAuthorityError(unavailable);
    throw new Error(unavailable);
  }
  const value = await response.json();
  signal.throwIfAborted();
  if (value?.snapshot !== source.snapshot || value?.token !== source.token ||
      (source.publicationId && value.publicationId !== source.publicationId)) throw new ScreenplayAuthorityError(unavailable);
}

export async function collectScreenplay(source: ExportSource, apiBase: string, signal: AbortSignal,
  progress: (pages: number) => void, fetcher: typeof fetch = fetch,
  onFirstPage?: (page: { scope: unknown; expires: string }) => void): Promise<ScreenplayEntry[]> {
  signal.throwIfAborted();
  const params = new URLSearchParams({ token: source.token, showEvents: source.showEvents ? "1" : "0" });
  let response: Response;
  try { response = await fetcher(apiBase + "/api/screenplay/document?" + params, { signal, cache: "no-store" }); }
  catch (error) { signal.throwIfAborted(); if (error instanceof TypeError) throw new TransientScreenplayError(unavailable); throw error; }
  if (!response.ok) {
    if (response.status === 403 || response.status === 409 || response.status === 410) throw new ScreenplayAuthorityError(unavailable);
    if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TransientScreenplayError(unavailable);
    throw new Error(unavailable);
  }
  let value: { token?: unknown; snapshot?: unknown; showEvents?: unknown; scope?: unknown; expires?: unknown; entries?: unknown; total_entries?: unknown };
  try {
    const body = await response.text();
    signal.throwIfAborted();
    if (body.length * 2 > 64 * 1024 * 1024) throw new Error(unavailable);
    value = JSON.parse(body);
  } catch (error) { signal.throwIfAborted(); if (error instanceof TypeError) throw new TransientScreenplayError(unavailable); throw error; }
  if (!value || value.snapshot !== source.snapshot || value.token !== source.token || value.showEvents !== source.showEvents)
    throw new ScreenplayAuthorityError(unavailable);
  if (!Array.isArray(value.entries) || value.entries.length > 100_000 || value.total_entries !== value.entries.length ||
      !value.scope || typeof value.scope !== "object" || typeof value.expires !== "string" ||
      !Number.isFinite(Date.parse(value.expires)) || Date.parse(value.expires) <= Date.now()) throw new Error(unavailable);
  onFirstPage?.({ scope: value.scope, expires: value.expires });
  progress(1);
  return value.entries as ScreenplayEntry[];
}

/** Only the signed response can establish that this is an unfiltered demo screenplay. */
export function isSingleDemoScreenplay(scope: unknown): boolean {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  const value = scope as Record<string, unknown>;
  return typeof value.demoId === "string" && value.demoId.length > 0 &&
    !value.day && !value.steamId && !value.sides;
}

/** Best-effort local thumbnails, bounded in count, bytes, concurrency and time. */
type AvatarFlight = { controller: AbortController; promise: Promise<Record<string, string>>; users: number; settled: boolean };
const avatarFlights = new Map<string, AvatarFlight>();
/** Share only live work in one signed scope. Completed images are never cached;
 * fresh exports still reauthorize and observe replaced or newly available files. */
export async function fetchCastAvatars(ids: string[], apiBase: string, signal: AbortSignal,
  source?: ExportSource): Promise<Record<string, string>> {
  signal.throwIfAborted();
  const queue = [...new Set(ids.filter(id => /^[0-9]{17}$/.test(id)))].slice(0, 32);
  const key = source ? JSON.stringify([apiBase, source.token, source.snapshot, source.showEvents, queue]) : undefined;
  let flight = key ? avatarFlights.get(key) : undefined;
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController();
    const created: AvatarFlight = { controller, promise: Promise.resolve({}), users: 0, settled: false };
    created.promise = loadCastAvatars(queue, apiBase, controller.signal).finally(() => {
      created.settled = true;
      if (key && avatarFlights.get(key) === created) avatarFlights.delete(key);
    });
    if (key && avatarFlights.size < 8) avatarFlights.set(key, created);
    flight = created;
  }
  const current = flight;
  current.users++;
  let aborted: (() => void) | undefined;
  try {
    return await Promise.race([current.promise, new Promise<never>((_resolve, reject) => {
      aborted = () => reject(signal.reason ?? new DOMException('Cancelled', 'AbortError'));
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    })]);
  } finally {
    if (aborted) signal.removeEventListener('abort', aborted);
    current.users--;
    if (!current.users && !current.settled) current.controller.abort();
  }
}
async function loadCastAvatars(ids: string[], apiBase: string, signal: AbortSignal): Promise<Record<string, string>> {
  signal.throwIfAborted();
  const result: Record<string, string> = {};
  if (typeof window === "undefined" || typeof createImageBitmap !== "function") return result;
  let base: URL;
  try { base = new URL(apiBase || "/", window.location.href); } catch { return result; }
  if (base.origin !== window.location.origin) return result;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 2000);
  const queue = [...new Set(ids.filter(id => /^[0-9]{17}$/.test(id)))].slice(0, 32);
  const load = async () => {
    while (queue.length && !controller.signal.aborted) {
      const id = queue.shift()!;
      try {
        const url = new URL(`${base.pathname.replace(/\/$/, "")}/api/speakers/${id}/avatar`, base.origin);
        const response = await fetch(url, { signal: controller.signal, cache: "no-store", redirect: "error" });
        if (!response.ok || !response.body || !/^image\/(png|jpeg|webp)(;|$)/i.test(response.headers.get("content-type") || "")) continue;
        const reader = response.body.getReader(), chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 65536) { await reader.cancel(); break; }
          chunks.push(part.value);
        }
        if (size > 65536 || controller.signal.aborted) continue;
        const bitmap = await createImageBitmap(new Blob(chunks as BlobPart[]));
        if (controller.signal.aborted) { bitmap.close(); continue; }
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 24;
        canvas.getContext("2d")?.drawImage(bitmap, 0, 0, 24, 24);
        bitmap.close();
        result[id] = canvas.toDataURL("image/jpeg", .7);
      } catch { /* Missing or malformed avatars are optional. */ }
    }
  };
  try {
    await Promise.race([Promise.all(Array.from({ length: 4 }, load)), new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }))]);
    signal.throwIfAborted();
    return result;
  } finally { clearTimeout(timer); controller.abort(); signal.removeEventListener("abort", cancel); }
}
