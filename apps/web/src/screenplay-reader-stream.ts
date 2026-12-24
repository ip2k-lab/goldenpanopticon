import { collectScreenplay, validateScreenplay, TransientScreenplayError, ScreenplayAuthorityError, type ExportSource } from './screenplay-export.ts';
import { physicalRewindTarget } from './screenplay-rewind.ts';
import { entriesFor, type ScreenplayEntry, type ScreenplayPage } from './screenplay-state.ts';

/** Stable source identity for restoring an initial cursor fragment after backfill. */
export function readerEntryKey(entry: ScreenplayEntry): string {
  if (entry.type === 'voice') return `voice:${entry.line.demo_id}:${entry.line.clip_id}`;
  if (entry.type === 'chat') return `chat:${entry.chat.demo_id}:${entry.chat.chat_id}`;
  return `event:${entry.event.demo_id}:${entry.event.event_id}`;
}

/** Initial and explicit demand stay bounded; an eligible visible single-demo
 * reader can separately opt into paced background completion. */
export class ScreenplayDemand {
  private budget = 2;
  private drain = false;
  private background = false;
  private target?: string;
  private prefetch = 0;
  private seen = new Set<string>();
  private wake?: () => void;
  private waiting: (value: boolean) => void;
  constructor(waiting: (value: boolean) => void = () => {}) { this.waiting = waiting; }
  get blocked() { return !this.drain && this.budget === 0 && (!this.target || this.seen.has(this.target)) && this.prefetch === 0; }
  request() { this.budget = Math.max(this.budget, 1); this.wake?.(); }
  all() { this.drain = true; this.wake?.(); }
  setBackground(enabled: boolean) { this.background = enabled; this.wake?.(); }
  follow(target: string) {
    if (target === this.target) return;
    this.target = target; this.prefetch = this.seen.has(target) ? 1 : 0; this.wake?.();
  }
  observe(entries: ScreenplayEntry[]) {
    const reached = !!this.target && this.seen.has(this.target);
    for (const entry of entries) {
      this.seen.add(readerEntryKey(entry));
      if (entry.type === 'voice') this.seen.add('clip:' + entry.line.clip_id);
    }
    if (this.target && !reached && this.seen.has(this.target)) this.prefetch = 1;
  }
  async take(signal: AbortSignal) {
    signal.throwIfAborted();
    while (this.blocked) {
      this.waiting(true);
      let aborted: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let elapsed = false;
      try {
        await new Promise<void>((resolve, reject) => {
          this.wake = resolve;
          if (!this.blocked) { resolve(); return; }
          // Yield between automatic requests so layout and input can run. A
          // visibility change wakes this wait and cancels the pending grant.
          if (this.background) timer = setTimeout(() => { elapsed = true; resolve(); }, 50);
          aborted = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          signal.addEventListener('abort', aborted, { once: true });
          if (signal.aborted) aborted();
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (aborted) signal.removeEventListener('abort', aborted);
        this.wake = undefined; this.waiting(false);
      }
      signal.throwIfAborted();
      if (elapsed && this.background) break;
    }
    if (this.budget > 0) this.budget--;
    if (this.target && this.seen.has(this.target) && this.prefetch > 0) this.prefetch--;
  }
}

/** Keep the initial paper readable while fetching the complete signed document.
 * A transient failure leaves the initial page available until the user retries. */
export async function streamScreenplayDocument(source: ExportSource, apiBase: string, signal: AbortSignal,
  initial: ScreenplayPage, publish: (entries: ScreenplayEntry[], complete: boolean, pages: number) => void,
  fetcher: typeof fetch = fetch, onBatch?: (page: ScreenplayPage, cursor: string | undefined) => void | boolean,
  _demand?: ScreenplayDemand, onTransient?: () => Promise<void>): Promise<void> {
  signal.throwIfAborted();
  if (!initial.previous && !(initial.page_index ?? 0)) publish(entriesFor(initial), !initial.next, 1);
  if (!initial.next && !initial.previous && !(initial.page_index ?? 0)) return;
  for (;;) {
    try {
      let metadata: {scope: unknown; expires: string} | undefined;
      const entries = await collectScreenplay(source, apiBase, signal, () => {}, fetcher, value => { metadata = value; });
      signal.throwIfAborted();
      if (!metadata || metadata.expires !== initial.expires) throw new Error('Signed scope changed');
      const completePage: ScreenplayPage = { ...initial, scope: metadata.scope as ScreenplayPage['scope'],
        entries, lines: [], next: null, previous: null, page_index: 0 };
      onBatch?.(completePage, undefined);
      signal.throwIfAborted();
      publish(entries, true, 1);
      return;
    } catch (error) {
      if (!(error instanceof TransientScreenplayError) || !onTransient) throw error;
      await onTransient(); signal.throwIfAborted();
    }
  }
}

/** A physical page retains global source ordinals; entries are only the sources
 * referenced by its positioned commands, never a prefix of the actor's book. */
export type ScreenplayPaperPage = {
  page: import('./screenplay-pdf').ScreenplayLayoutPage & {castAvatars?: {steamId:string; x:number; y:number; size:number}[]};
  totalPages: number;
  totalEntries: number;
  entries: { index: number; entry: ScreenplayEntry }[];
  publicationId: string;
  policyRevision: string;
  token: string;
  snapshot: string;
  expires: string;
  scope: ScreenplayPage['scope'];
  adjacent?: {page: ScreenplayPaperPage['page']; entries: ScreenplayPaperPage['entries']};
  /** Whole-book stops, returned once when requested with `contents`. */
  contents?: import('./screenplay-pdf').ScreenplayContentsItem[];
};
export type PaperTarget = { page: number | 'last' } | { clipId: string } | { entryIndex: number };
type PaperSource = { adjacent?: boolean; contents?: boolean; token?: string; snapshot?: string; steamId?: string; demoId?: string; showEvents: boolean };
export function screenplayPaperQuery(source: PaperSource, target: PaperTarget) {
  const params = new URLSearchParams({ variant: source.showEvents ? 'expanded' : 'compact' });
  if (source.adjacent) params.set('adjacent', '1');
  if (source.contents) params.set('contents', '1');
  if (source.token) params.set('token', source.token);
  if (source.steamId) params.set('steamId', source.steamId);
  if (source.demoId) params.set('demoId', source.demoId);
  params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  if ('page' in target) params.set('page', String(target.page));
  else if ('clipId' in target) params.set('clip_id', target.clipId);
  else params.set('entry_index', String(target.entryIndex));
  return params;
}
export async function readScreenplayPaper(source: PaperSource, apiBase: string, signal: AbortSignal,
  target: PaperTarget, fetcher: typeof fetch = fetch): Promise<ScreenplayPaperPage> {
  const response = await fetcher(apiBase + '/api/screenplay/paper?' + screenplayPaperQuery(source, target), { signal, cache: 'no-store' });
  if (response.status === 409 || response.status === 410 || response.status === 403) throw new ScreenplayAuthorityError('Screenplay unavailable');
  if (!response.ok) throw new Error('Could not load this physical page');
  // Bound one response, independently of the size or page count of the book.
  const limit = 64 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > limit) throw new Error('Physical page resource limit');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Physical page unavailable');
  let size = 0, text = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new Error('Physical page resource limit');
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } catch (cause) { await reader.cancel().catch(() => {}); throw cause; }
  finally { reader.releaseLock(); }
  signal.throwIfAborted();
  const result = JSON.parse(text) as ScreenplayPaperPage;
  return validatePaperResult(result, source, target);
}
function validatePaperResult(result: ScreenplayPaperPage, source: PaperSource, target: PaperTarget): ScreenplayPaperPage {
  const scope = result.scope as {steamId?: string; demoId?: string; sides?: boolean} | undefined;
  if (!result.token || !result.snapshot || (source.token && result.token !== source.token) ||
      (source.snapshot && result.snapshot !== source.snapshot) || (source.demoId && source.demoId !== scope?.demoId) ||
      (source.steamId && (source.steamId !== scope?.steamId || !scope.sides)) || !Number.isFinite(Date.parse(result.expires)) ||
      Date.parse(result.expires) <= Date.now() || !Number.isSafeInteger(result.totalPages) || result.totalPages < 1 ||
      !Number.isSafeInteger(result.page?.number) || result.page.number < 1 || result.page.number > result.totalPages ||
      !Array.isArray(result.page.elements) || !Array.isArray(result.entries) ||
      !Number.isSafeInteger(result.totalEntries) || result.totalEntries < 0 ||
      typeof result.publicationId !== 'string' || typeof result.policyRevision !== 'string') throw new ScreenplayAuthorityError('Physical page binding mismatch');
  const indices = new Set<number>();
  for (const { index, entry } of result.entries) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= result.totalEntries || indices.has(index) || !entry ||
        !['voice', 'chat', 'event'].includes(entry.type)) throw new Error('Invalid physical page source');
    indices.add(index);
  }
  for (const command of result.page.elements) if (command.kind === 'text') {
    if ((command.entryIndex !== null && !indices.has(command.entryIndex)) || command.entryIndices?.some(index => !indices.has(index)))
      throw new Error('Missing physical page source');
  }
  if ('page' in target && typeof target.page === 'number' && result.page.number !== target.page) throw new Error('Physical page mismatch');
  if (source.contents || result.contents !== undefined) validatePaperContents(result);
  if (result.adjacent) {
    if (result.page.number !== 1 || !Array.isArray(result.adjacent.entries) || result.adjacent.entries.length > 250 ||
        new TextEncoder().encode(JSON.stringify(result.adjacent)).length > 256 * 1024) throw new Error('Invalid adjacent paper page');
    validatePaperResult({...result, page: result.adjacent.page, entries: result.adjacent.entries, adjacent: undefined}, source, {page: 2});
  }
  return result;
}

const contentKinds = new Set(['map', 'round', 'capture']);
/** Contents point inside this book, in sheet order; only maps carry an instant. */
function validatePaperContents(result: ScreenplayPaperPage) {
  const items = result.contents;
  if (!Array.isArray(items) || items.length > 50000) throw new Error('Invalid screenplay contents');
  let previous = 1;
  for (const item of items) {
    if (!item || !contentKinds.has(item.kind) || typeof item.label !== 'string' || !item.label || item.label.length > 512 ||
        !Number.isSafeInteger(item.pageNumber) || item.pageNumber < previous || item.pageNumber > result.totalPages ||
        !Number.isSafeInteger(item.entryIndex) || item.entryIndex < 0 || item.entryIndex >= result.totalEntries ||
        (item.kind === 'map' ? item.recordedAt !== null && (typeof item.recordedAt !== 'string' || !Number.isFinite(Date.parse(item.recordedAt)))
          : item.recordedAt !== undefined)) throw new Error('Invalid screenplay contents');
    previous = item.pageNumber;
  }
}

/** One visible page, one in-flight navigation. The optional adjacent opening
 * sheet is single-use and never exposed without fresh authority/publication
 * validation. Other turns fetch the requested page; no book traversal/cache. */
export class ScreenplayPaperReader {
  private pending?: AbortController;
  private adjacent?: ScreenplayPaperPage;
  private publication?: string;
  private revision?: string;
  private contents?: ScreenplayPaperPage['contents'];
  private source: ExportSource;
  private apiBase: string;
  private fetcher: typeof fetch;
  constructor(source: ExportSource, apiBase: string, fetcher: typeof fetch = fetch, initial?: ScreenplayPaperPage) {
    this.publication = initial?.publicationId; this.revision = initial?.policyRevision; this.contents = initial?.contents;
    if (initial?.adjacent) this.adjacent = {...initial, ...initial.adjacent, adjacent: undefined};
    this.source = source; this.apiBase = apiBase; this.fetcher = fetcher;
  }
  cancel() { this.pending?.abort(); this.pending = undefined; this.adjacent = undefined; }
  async load(target: PaperTarget, signal: AbortSignal): Promise<ScreenplayPaperPage | undefined> {
    const adjacent = this.adjacent;
    this.cancel();
    const controller = new AbortController();
    this.pending = controller;
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try {
      let result: ScreenplayPaperPage;
      if (adjacent && 'page' in target && target.page === adjacent.page.number) {
        await validateScreenplay({...this.source, publicationId: adjacent.publicationId}, this.apiBase, controller.signal, this.fetcher);
        result = adjacent;
      } else result = await readScreenplayPaper({...this.source, contents: !this.contents}, this.apiBase, controller.signal, target, this.fetcher);
      if (controller.signal.aborted || this.pending !== controller) return;
      if ((this.publication && result.publicationId !== this.publication) || (this.revision && result.policyRevision !== this.revision))
        throw new ScreenplayAuthorityError('Physical publication changed');
      this.publication = result.publicationId; this.revision = result.policyRevision;
      // Contents are read once per publication and travel with every turn.
      this.contents ??= result.contents;
      return this.contents ? {...result, contents: this.contents} : result;
    } catch (cause) { if (!controller.signal.aborted) throw cause; }
    finally { signal.removeEventListener('abort', abort); if (this.pending === controller) this.pending = undefined; }
  }
}

/** Resolve half-page rewind using at most the current and one preceding sheet. */
export function paperRewindTarget(current: ScreenplayPaperPage, previous: ScreenplayPaperPage | undefined, clipId: string) {
  const sources = new Map([...previous?.entries ?? [], ...current.entries].map(item => [item.index, item.entry]));
  const ordinals = [...sources.keys()].sort((a, b) => a - b);
  const local = new Map(ordinals.map((index, dense) => [index, dense]));
  const pages = [...previous ? [previous.page] : [], current.page].map(page => ({ ...page, elements: page.elements.map(element =>
    element.kind !== 'text' ? element : { ...element, entryIndex: element.entryIndex === null ? null : local.get(element.entryIndex)!,
      entryIndices: element.entryIndices?.map(index => local.get(index)!) }) }));
  return physicalRewindTarget({ pages }, ordinals.map(index => sources.get(index)!), clipId, current.page.number);
}
