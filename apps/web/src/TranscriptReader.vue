<script setup lang="ts">
import ArchiveInterval from './ArchiveInterval.vue';
import TablePager from "./TablePager.vue";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, useId, nextTick, provide } from "vue";
import {
  exactSeconds,
  inclusiveRange,
  selectedFromRange,
  transcriptHref,
  transcriptQuery,
  transcriptPageFilters,
  wordKey,
} from "./transcript-state";
import type {
  SelectedWord,
  TranscriptFilters,
  TranscriptLine,
  TranscriptWord,
} from "./transcript-state";
import "./transcript-reader.css";
import LinePlayer from "./LinePlayer.vue";
import PlaybackTransport from './PlaybackTransport.vue';
import { siteMix, siteMuted, syncNativeMute } from './site-audio';
import { ScreenplayPlayback, type PlaybackState } from './screenplay-playback';
import { toast } from "vue-sonner";
import CartToggle from "./CartToggle.vue";
import { cart, cartKey, toggleCart, addCartExcerpt, type CartAddResult, type CartSpeaker } from "./cart-state";
import { prepareCartFeedback, showCartAddition } from "./cart-feedback";
import ScreenplayDocument from "./ScreenplayDocument.vue";
import { ScreenplayDemand, streamScreenplayDocument, readerEntryKey, ScreenplayPaperReader, readScreenplayPaper, type ScreenplayPaperPage, type PaperTarget, paperRewindTarget } from "./screenplay-reader-stream";
import { readExportPage, validateScreenplay, ScreenplayAuthorityError, isSingleDemoScreenplay, fetchCastAvatars } from "./screenplay-export";
import type { PdfCredits } from "./screenplay-pdf";
import { fetchScreenplayCredits, screenplayTitle, castAvatarIds } from "./screenplay-credits";
import TranscriptDownload from "./TranscriptDownload.vue";
import ScreenplayStopsMenu from "./ScreenplayStopsMenu.vue";
import VoiceLineTable from "./VoiceLineTable.vue";
import CompactDemoTable from "./CompactDemoTable.vue";
import TranscriptWords from "./TranscriptWords.vue";
import { entriesFor, eventAction, readEventPreference, eventPreferenceKey } from "./screenplay-state";
import type { ScreenplayEntry, ScreenplayPage } from "./screenplay-state";
import ReaderSpread from "./ReaderSpread.vue";
import { ViewerTransport, viewerTransportState } from "./viewer-transport";
import { SyncDriver } from "./sync-driver";
import { jumpHides, keepJump, stopAt, type Stop, type StopJump } from "./sync-stop";
import { initialSyncState, watchableDemo, type SyncState } from "./sync-controller";
import { fetchSyncIndex, lineAt, lineSeekTarget, wordSeekTarget, type SyncIndex } from "./sync-index";
import { watchHref, watchLinkEnabled } from "./watch-link";
import { nameClicksKey } from "./player-name-clicks";
const props = withDefaults(
  defineProps<{
    filters: TranscriptFilters;
    apiBase?: string;
    source?: "screenplay" | "recent";
    title?: string;
    actorSides?: boolean;
  }>(),
  {
    apiBase: "",
    source: "screenplay",
  },
);
const emit = defineEmits<{ navigate: [filters: TranscriptFilters] }>();
const page = ref<ScreenplayPage>();
const busy = ref(false);
const credits = shallowRef<PdfCredits>();
const orderedEntries = shallowRef<ScreenplayEntry[]>([]);
const sourceBatches = new Map<string, { page: ScreenplayPage; cursor: string | undefined }>();
const pendingPhysicalClip = ref<string>();
const boundedPaper = computed(() => props.source === 'screenplay' && !tableView.value &&
  (!effectiveFilters.value.day && (!!effectiveFilters.value.demoId || !!effectiveFilters.value.steamId)));
const paperPage = shallowRef<ScreenplayPaperPage>();
const paperBusy = ref(false);
const emptySides = computed(() => !!effectiveFilters.value.steamId && paperPage.value?.totalEntries === 0);
let paperReader: ScreenplayPaperReader | undefined;
let paperNavigation = 0;
const paperDownload = computed(() => boundedPaper.value && page.value ? props.apiBase + '/api/screenplay/paper.pdf?' +
  new URLSearchParams({ token: page.value.token, variant: showEvents.value ? 'expanded' : 'compact', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) : undefined);
function paperBatch(result: ScreenplayPaperPage): ScreenplayPage {
  const entries = result.entries.slice().sort((a, b) => a.index - b.index).map(item => item.entry);
  return { token: result.token, snapshot: result.snapshot, expires: result.expires, scope: result.scope,
    entries, lines: entries.flatMap(entry => entry.type === 'voice' ? [entry.line] : []),
    previous: result.page.number > 1 ? String(result.page.number - 1) : null,
    next: result.page.number < result.totalPages ? String(result.page.number + 1) : null,
    total_entries: result.totalEntries, entry_offset: result.entries[0]?.index ?? 0 };
}
function publishPaper(result: ScreenplayPaperPage) {
  const batch = paperBatch(result);
  // Retain exactly one page of source rows and URLs. Selection holds only its
  // bounded word metadata, so page turns do not lose a pending excerpt.
  sourceBatches.clear(); rootBatch = undefined;
  registerBatch(batch); rootBatch = batch; playbackPapers.set(batch, result);
  paperPage.value = result;
  physicalEntries.value = batch.entries!; orderedEntries.value = batch.entries!;
  physicalComplete.value = true; physicalPreview.value = false; physicalFailed.value = false;
}
async function loadPaper(target: PaperTarget) {
  const controller = request, reader = paperReader;
  if (!controller || !reader || controller.signal.aborted) return;
  const navigation = ++paperNavigation;
  paperBusy.value = true; error.value = "";
  try {
    const result = await reader.load(target, controller.signal);
    if (!result || controller !== request) return;
    publishPaper(result);
  } catch (cause) {
    if (!controller.signal.aborted && controller === request) {
      if (cause instanceof ScreenplayAuthorityError) discardSignedDocument();
      else { physicalFailed.value = !paperPage.value; error.value = 'Couldn’t load this page. Try again.'; }
    }
  } finally { if (controller === request && navigation === paperNavigation) paperBusy.value = false; }
}

let rootBatch: ScreenplayPage | undefined;
const physicalDocument = ref<InstanceType<typeof ScreenplayDocument>>();
async function readerLayoutForExport(entries: ScreenplayEntry[], expectedCredits: PdfCredits | undefined, signal: AbortSignal) {
  await nextTick();
  signal.throwIfAborted();
  return physicalDocument.value?.layoutForExport(entries, expectedCredits, signal);
}
const streamedEntries = computed<readonly ScreenplayEntry[]>(() => orderedEntries.value);
function registerBatch(batch: ScreenplayPage, cursor?: string) {
  if (!cursor && !batch.previous && !(batch.page_index ?? 0)) rootBatch = batch;
  for (const entry of entriesFor(batch)) if (entry.type === 'voice') sourceBatches.set(entry.line.clip_id, { page: batch, cursor });
}
function sourcePageForClip(clipId: string) { return sourceBatches.get(clipId); }
function gotoLine(clipId: string) {
  pendingPhysicalClip.value = clipId;
  if (boundedPaper.value && !physicalEntries.value.some(entry => entry.type === 'voice' && entry.line.clip_id === clipId)) { void loadPaper({ clipId }); return; }
  physicalDemand?.follow('clip:' + clipId);
  void physicalDocument.value?.gotoLine(clipId);
}
watch(physicalDocument, document => { if (document && pendingPhysicalClip.value) void document.gotoLine(pendingPhysicalClip.value); });
defineExpose({ sourcePageForClip, streamedEntries, gotoLine });
let physicalDemand: ScreenplayDemand | undefined;
let physicalReady = false;
let completedEvents: boolean | undefined;
const documentFlight = shallowRef<{ token: string; snapshot: string; showEvents: boolean;
  promise: Promise<{ entries: ScreenplayEntry[]; scope: unknown; token: string; snapshot: string; expires: string }> }>();
let exportBusy = false;
let checkPhysicalExpiry: (() => void) | undefined;
function syncBackgroundDemand() {
  checkPhysicalExpiry?.();
  physicalDemand?.setBackground(physicalReady && !!creditsDemo.value && !document.hidden && !exportBusy);
}
function setExportBusy(value: boolean) { exportBusy = value; syncBackgroundDemand(); }
function physicalLayoutReady() {
  physicalReady = true;
  syncBackgroundDemand();
}
const physicalAnchor = ref<string>();
const physicalEntries = shallowRef<ScreenplayEntry[]>([]);
const physicalPreview = ref(false);
const physicalComplete = ref(false), physicalFailed = ref(false);
const physicalRetryPending = ref(false), physicalRetryPrompt = ref(false);
let resumePhysical: (() => void) | undefined;
function physicalMore(intent: 'next' | 'end', unavailable: boolean) {
  if (physicalRetryPending.value && unavailable) physicalRetryPrompt.value = true;
  if (intent === 'end') physicalDemand?.all(); else physicalDemand?.request();
}
function retryPhysicalStream() { resumePhysical?.(); }

const scopeGeneration = ref(0);
const creditsBusy = ref(false);
const creditsFailed = ref(false);
const creditsDemo = computed(() => !tableView.value && props.source === 'screenplay' && !props.actorSides && isSingleDemoScreenplay(page.value?.scope)
  ? (page.value!.scope as { demoId: string }).demoId : undefined);
async function locateClip() {
  if (!tableView.value && props.source !== 'recent') return;
  const clip = page.value?.located_clip_id;
  if (!clip) return;
  await nextTick();
  if (clip !== page.value?.located_clip_id) return;
  const target = Array.from(reader.value?.querySelectorAll<HTMLElement>('[data-clip-id]') ?? []).find(node => node.dataset.clipId === clip);
  target?.focus({ preventScroll: true });
  if (!spread.value?.holds(true)) target?.scrollIntoView({ block: 'center' });
}
function discardSignedDocument() {
  paperReader?.cancel(); paperPage.value = undefined;
  physicalEntries.value = []; orderedEntries.value = []; sourceBatches.clear();
  rootBatch = undefined; documentFlight.value = undefined; credits.value = undefined; selected.value.clear();
  pendingPhysicalClip.value = undefined; physicalFailed.value = true;
  physicalComplete.value = false; creditsBusy.value = false;
  playback.stop(); cancelRender(); request?.abort();
  page.value = undefined; loadFailed.value = true;
  error.value = 'This screenplay is no longer available. Reload it to try again.';
}
async function loadCredits() {
  const current = page.value, demo = creditsDemo.value, controller = request;
  if (!current || !demo || !controller || controller.signal.aborted) return;
  const { signal } = controller;
  creditsBusy.value = true; creditsFailed.value = false;
  try {
    const data = await fetchScreenplayCredits(current.token, current.snapshot, props.apiBase, signal);
    signal.throwIfAborted();
    if (data.demo_id !== demo) throw new Error('Credits scope mismatch');
    const source = { token: current.token, snapshot: current.snapshot, showEvents: showEvents.value };
    await validateScreenplay(source, props.apiBase, signal);
    signal.throwIfAborted();
    if (controller !== request) return;
    // Authorized text and reserved portrait space can render before optional images.
    const authorized = { ...data, title: screenplayTitle(data), avatars: {} };
    credits.value = authorized;
    creditsBusy.value = false;
    await nextTick();
    const avatars = await fetchCastAvatars(castAvatarIds(data.cast), props.apiBase, signal, source);
    signal.throwIfAborted();
    if (controller !== request) return;
    // An avatar response must never resurrect credits withdrawn while it waited.
    await validateScreenplay(source, props.apiBase, signal);
    signal.throwIfAborted();
    if (controller === request && Object.keys(avatars).length) credits.value = { ...authorized, avatars };
  } catch (cause) {
    if (!signal.aborted && controller === request) {
      if (cause instanceof ScreenplayAuthorityError) discardSignedDocument();
      else creditsFailed.value = true;
    }
  } finally { if (!signal.aborted && controller === request) creditsBusy.value = false; }
}
async function preparePhysical(current: ScreenplayPage, controller: AbortController, initial?: ScreenplayPaperPage) {
  const { signal } = controller;
  const expires = Date.parse(current.expires);
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const checkExpiry = () => {
    if (signal.aborted || request !== controller || !Number.isFinite(expires)) return;
    if (Date.now() >= expires) {
      physicalEntries.value = []; orderedEntries.value = []; sourceBatches.clear();
      pendingPhysicalClip.value = undefined; physicalFailed.value = true;
      playback.stop(); controller.abort(); return;
    }
    expiryTimer = setTimeout(checkExpiry, Math.min(expires - Date.now(), 2_147_483_647));
  };
  checkPhysicalExpiry = () => { if (expiryTimer !== undefined) clearTimeout(expiryTimer); checkExpiry(); };
  signal.addEventListener('abort', () => {
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    if (checkPhysicalExpiry === checkVisibilityExpiry) checkPhysicalExpiry = undefined;
  }, { once: true });
  const checkVisibilityExpiry = checkPhysicalExpiry;
  checkExpiry();
  if (signal.aborted) return;
  physicalComplete.value = false; physicalFailed.value = false;
  if (boundedPaper.value) {
    physicalEntries.value = []; orderedEntries.value = [];
    paperReader = new ScreenplayPaperReader({ token: current.token, snapshot: current.snapshot, showEvents: showEvents.value }, props.apiBase, fetch, initial);
    if (initial) { publishPaper(initial); return; }
    await loadPaper(current.located_clip_id ? { clipId: current.located_clip_id } : { page: 1 });
    return;
  }
  const documentEvents = showEvents.value; completedEvents = undefined; documentFlight.value = undefined;
  physicalRetryPending.value = false; physicalRetryPrompt.value = false;
  void loadCredits();
  physicalReady = false;
  const demand = new ScreenplayDemand();
  physicalDemand = demand;
  const initialTarget = current.located_clip_id ? 'clip:' + current.located_clip_id : physicalAnchor.value;
  if (initialTarget) demand.follow(initialTarget);
  const rootClips = new Set<string>();
  let priorityTarget: string | undefined;
  try {
    let rejectExport!: (error: Error) => void;
    const exportFailure = new Promise<never>((_, reject) => { rejectExport = reject; });
    let promise: Promise<{ entries: ScreenplayEntry[]; scope: unknown; token: string; snapshot: string; expires: string }>;
    const operation = streamScreenplayDocument({ token: current.token, snapshot: current.snapshot, showEvents: documentEvents }, props.apiBase, signal, current,
      (entries, complete) => {
        if (signal.aborted || request !== controller) return;
        // Keep the pinned located fragment visible while root backfill has not
        // reached it yet. Otherwise a fast first root response can erase the
        // useful deep-link preview before its font/layout has finished loading.
        orderedEntries.value = entries;
        const waitingForLocated = current.located_clip_id
          ? !entries.some(entry => entry.type === 'voice' && entry.line.clip_id === current.located_clip_id)
          : !!physicalAnchor.value && !entries.some(entry => readerEntryKey(entry) === physicalAnchor.value);
        if (!waitingForLocated || complete) {
          physicalEntries.value = entries; physicalPreview.value = false;
        }
        completedEvents = complete ? documentEvents : undefined;
        physicalComplete.value = complete;
      }, fetch, (batch, cursor) => {
        if (signal.aborted || request !== controller) return false;
        registerBatch(batch, cursor);
        for (const entry of entriesFor(batch)) if (entry.type === 'voice') rootClips.add(entry.line.clip_id);
        const target = playbackState.value.line?.clip_id || pendingPhysicalClip.value || current.located_clip_id;
        if (target && rootClips.has(target) && target !== priorityTarget) { priorityTarget = target; return true; }
        return !target && entriesFor(batch).some(entry => readerEntryKey(entry) === physicalAnchor.value);
      }, demand, async () => {
        // A signed located preview also remains readable while root backfill is unavailable.
        if (!Number.isFinite(expires) || expires <= Date.now()) throw new Error('Reader scope expired');
        physicalRetryPending.value = true;
        // An export shares this attempt, not the reader's later user-driven
        // retry. Let its own error UI offer an immediate independent retry.
        rejectExport(new Error('Reader document unavailable'));
        if (documentFlight.value?.promise === promise) documentFlight.value = undefined;
        if (physicalPreview.value) physicalRetryPrompt.value = true;
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: Error) => {
            signal.removeEventListener('abort', aborted);
            if (resumePhysical === resume) resumePhysical = undefined;
            physicalRetryPending.value = false; physicalRetryPrompt.value = false;
            if (error) reject(error); else resolve();
          };
          const resume = () => { if (Date.now() >= expires) finish(new Error('Reader scope expired')); else { demand.request(); finish(); } };
          const aborted = () => finish(new Error('Reader cancelled'));
          resumePhysical = resume;
          signal.addEventListener('abort', aborted, { once: true });
          if (signal.aborted) aborted();
        });
      });
    promise = Promise.race([operation.then(() => {
      if (signal.aborted || request !== controller || !physicalComplete.value) throw new Error('Reader unavailable');
      return { entries: orderedEntries.value, scope: current.scope, token: current.token, snapshot: current.snapshot, expires: current.expires };
    }), exportFailure]);
    void promise.catch(() => {});
    documentFlight.value = { token: current.token, snapshot: current.snapshot, showEvents: documentEvents, promise };
    await operation;
  } catch {
    if (!signal.aborted && request === controller) {
      // A withdrawn/mismatched sequence cannot leave stale dialogue or cast visible.
      discardSignedDocument();
    }
  }
}
function retryPhysical() {
  if (!page.value) return;
  request?.abort(); request = new AbortController();
  scopeGeneration.value++;
  physicalEntries.value = entriesFor(page.value);
  physicalPreview.value = !!page.value.previous || (page.value.page_index ?? 0) > 0;
  void preparePhysical(page.value, request);
}
const rendering = ref(false);
const error = ref("");
const loadFailed = ref(false);
const reader = ref<HTMLElement>();
const preview = ref("");
type ReaderWord = SelectedWord & { order?: string; speaker?: string; steamId?: string | null; cuttable?: boolean };
const selected = ref(new Map<string, ReaderWord>());
const headingId = useId();
const interactionMode = ref<'playback' | 'line' | 'words'>('playback');
const selectionMode = computed(() => interactionMode.value === 'words');
const playbackMode = computed(() => props.source !== 'recent' && interactionMode.value === 'playback');
watch(interactionMode, () => {
  playback.stop();
  active?.pause();
  linePlayer.value?.clear();
  clearSelection();
  window.getSelection()?.removeAllRanges();
}, { flush: 'sync' });
const tableView = ref(false);
const fitPage = ref(true);
const showEvents = ref(readEventPreference());
const anchor = ref("");
const localFilters = ref<TranscriptFilters>();
function confirmCart(result: CartAddResult, origin: DOMRect, message: string) {
  if (result === "added") showCartAddition(origin);
  if (result === "added") toast.success(message);
  else if (result === "duplicate") toast("Already in cart");
}
async function addLine(line: TranscriptLine, event: MouseEvent) {
  if (!page.value || !line.audio_url) return;
  const origin = event.detail ? new DOMRect(event.clientX, event.clientY) :
    (event.currentTarget instanceof Element ? event.currentTarget.getBoundingClientRect() : new DOMRect(innerWidth / 2, innerHeight / 2));
  const clip = { ...line, snapshot: page.value.snapshot };
  if (!cart.value.some(item => cartKey(item) === cartKey(clip))) prepareCartFeedback();
  if (await toggleCart(clip)) {
    showCartAddition(origin);
    toast.success("Added dialogue to cart");
  }
}
const cartLineKeys = computed(() => new Set(cart.value.map(cartKey)));
const selectedKeys = computed(() => new Set(selected.value.keys()));
const entries = computed(() => (page.value ? entriesFor(page.value) : []));
const readerEntries = computed(() => !tableView.value && props.source === 'screenplay' ? physicalEntries.value : entries.value);
const effectiveFilters = computed(() => localFilters.value ?? props.filters);
const compactDemo = computed(() => props.source !== "recent" && tableView.value && !props.actorSides && !!(effectiveFilters.value.demoId || (page.value?.scope as TranscriptFilters | undefined)?.demoId));
const linePlayer = ref<InstanceType<typeof LinePlayer>>();
const continuePlayback = ref(true);
const playbackState = ref<PlaybackState>({ status: 'idle', muted: false, message: '', shortClip: false });
const playbackPapers = new WeakMap<ScreenplayPage, ScreenplayPaperPage>();
async function rewindPaper(line: TranscriptLine, bound: ScreenplayPage, signal: AbortSignal) {
  if (!boundedPaper.value) return undefined;
  const current = playbackPapers.get(bound);
  if (!current) return undefined;
  const active = current.page.elements.find(element => element.kind === 'text' && element.part === 'body' &&
    current.entries.some(item => item.index === element.entryIndex && item.entry.type === 'voice' && item.entry.line.clip_id === line.clip_id));
  let target = paperRewindTarget(current, undefined, line.clip_id), source = current;
  if (active && active.y < 396 && current.page.number > 1) {
    const previous = await readScreenplayPaper({ token: bound.token, snapshot: bound.snapshot, showEvents: showEvents.value }, props.apiBase, signal, { page: current.page.number - 1 });
    if (previous.publicationId !== current.publicationId || previous.policyRevision !== current.policyRevision)
      throw new Error('The screenplay changed. Reload it before continuing.');
    target = paperRewindTarget(current, previous, line.clip_id);
    if (target?.page === previous.page.number) source = previous;
  }
  if (!target) return undefined;
  const batch = paperBatch(source); playbackPapers.set(batch, source);
  const entry = source.entries.find(item => item.entry.type === 'voice' && item.entry.line.clip_id === target!.line.clip_id)?.entry;
  return entry?.type === 'voice' ? { line: entry.line, page: batch, select: () => publishPaper(source) } : undefined;
}
const playback = new ScreenplayPlayback({
  audio: () => new Audio(),
  url: line => props.apiBase + line.audio_url,
  page: () => tableView.value ? page.value : rootBatch ?? page.value,
  get rewindPage() { return boundedPaper.value ? rewindPaper : undefined; },
  rewindTarget: line => {
    if (tableView.value) return;
    const target = physicalDocument.value?.rewindTarget(line.clip_id);
    const batch = target && sourcePageForClip(target.line.clip_id);
    if (!target || !batch) { physicalDemand?.request(); return null; }
    return { line: target.line, page: batch.page,
      select: () => physicalDocument.value?.turn(target.page, false, true) };
  },
  beforePlay: () => {
    linePlayer.value?.clear();
    document.querySelectorAll('audio').forEach(audio => audio.pause());
  },
  change: state => { playbackState.value = state; },
  fetchPage: async (bound, cursor, signal) => {
    if (boundedPaper.value) {
      const result = await readScreenplayPaper({ token: bound.token, snapshot: bound.snapshot, showEvents: showEvents.value }, props.apiBase, signal, { page: cursor ? Number(cursor) : 1 });
      const known = paperPage.value;
      if (known && (result.publicationId !== known.publicationId || result.policyRevision !== known.policyRevision)) {
        discardSignedDocument(); throw new Error('The screenplay changed. Reload it before continuing.');
      }
      // An entry continued on two sheets must play once. Exclude the previous
      // sheet's tail by global ordinal; all other source rows retain order.
      let batch = paperBatch(result);
      const old = playbackPapers.get(bound);
      if (cursor && old && Number(cursor) > old.page.number) {
        const tail = old.entries.find(item => item.entry.type === 'voice' && item.entry.line.clip_id === playbackState.value.line?.clip_id)?.index;
        if (tail !== undefined) {
          const entries = result.entries.filter(item => item.index > tail).map(item => item.entry);
          batch = { ...batch, entries, lines: entries.flatMap(entry => entry.type === 'voice' ? [entry.line] : []) };
        }
      }
      playbackPapers.set(batch, result);
      return batch;
    }
    if (!tableView.value) {
      try { return await readExportPage({ token: bound.token, snapshot: bound.snapshot, showEvents: showEvents.value }, props.apiBase, signal, cursor); }
      catch (cause) { signal.throwIfAborted(); if (cause instanceof ScreenplayAuthorityError) discardSignedDocument(); throw new Error('Could not continue this transcript. Reload it to try again.'); }
    }
    const params = new URLSearchParams({ token: bound.token, limit: '100', showEvents: showEvents.value ? '1' : '0' });
    if (cursor) params.set('cursor', cursor);
    if (compactDemo.value) params.set('projection', 'compact');
    const response = await fetch(props.apiBase + '/api/screenplay?' + params, { signal });
    if (response.status === 409 || response.status === 410) discardSignedDocument();
    if (!response.ok) throw new Error('Could not continue this transcript. Reload it to try again.');
    return await response.json() as ScreenplayPage;
  },
  showPage: (next, cursor) => {
    if (boundedPaper.value) {
      const result = playbackPapers.get(next);
      if (result) publishPaper(result);
      return;
    }
    registerBatch(next, cursor);
    // The transport owns its API cursor. Physical paper navigation is local;
    // replacing the reader scope here would destroy the stream/selection state.
    if (!tableView.value) return;
    const { clipId: _clipId, cursor: _cursor, ...scope } = effectiveFilters.value;
    localFilters.value = { ...scope, token: next.token, ...(cursor ? { cursor } : {}) };
    page.value = next;
  },
});
watch(() => playbackState.value.line?.clip_id, async clipId => {
  if (!clipId) return;
  await nextTick();
  if (!playbackMode.value || playbackState.value.line?.clip_id !== clipId) return;
  if (!tableView.value) { gotoLine(clipId); return; }
  Array.from(reader.value?.querySelectorAll<HTMLElement>('[data-clip-id]') ?? [])
    .find(node => node.dataset.clipId === clipId)?.scrollIntoView({ block: 'nearest' });
});
watch(siteMuted, value => playback.setMuted(value), { immediate: true, flush: 'sync' });

// Synced view: the demo viewer owns time and all audio; the page is controller and
// display (item-3 design 6.1, table iv). The reducer is sync-controller.ts.
const syncState = shallowRef<SyncState>(initialSyncState());
const syncIndex = shallowRef<SyncIndex>();
const spread = ref<InstanceType<typeof ReaderSpread>>();
const syncToggle = ref<HTMLButtonElement>();
const watchableId = ref<string>();
const syncOn = computed(() => syncState.value.phase !== 'OFF');
const syncDemo = computed(() => props.source === 'screenplay' && !props.actorSides && isSingleDemoScreenplay(page.value?.scope)
  ? (page.value!.scope as { demoId: string }).demoId : undefined);
/** A demo's own page, where Watch may still arrive: on phones the toolbar keeps its row for it. */
const mayWatch = computed(() => !!syncDemo.value || (props.source === 'screenplay' && !props.actorSides && !!effectiveFilters.value.demoId));
const syncAvailable = computed(() => !!syncDemo.value && watchableId.value === syncDemo.value);
let untimedLine: TranscriptLine | undefined;
let syncToken: string | undefined;
let indexRequest: AbortController | undefined;
let watchRequest: AbortController | undefined;
function pauseHostMedia() {
  playback.stop();
  if (linePlayer.value?.source) linePlayer.value.clear();
  document.querySelectorAll('audio').forEach(audio => audio.pause());
}
function loadSyncIndex(attempt = 1) {
  indexRequest?.abort(); syncIndex.value = undefined;
  const current = page.value;
  syncToken = current?.token;
  if (!current) return;
  const controller = indexRequest = new AbortController();
  fetchSyncIndex({ token: current.token, snapshot: current.snapshot, showEvents: showEvents.value }, props.apiBase, controller.signal)
    .then(index => { if (indexRequest === controller && page.value?.token === index.token) syncIndex.value = index; })
    .catch(cause => {
      // A refusal (403/409/410) waits for the page's own refetch; anything else retries a few times.
      if (controller.signal.aborted || cause instanceof ScreenplayAuthorityError || attempt >= 3) return;
      setTimeout(() => {
        if (indexRequest === controller && syncOn.value && page.value?.token === current.token) loadSyncIndex(attempt + 1);
      }, 5_000 * attempt);
    });
}
/** The stop the demo is being taken to (syncStop below). Declared first: the mute watch makes the driver report during setup. */
const stopJump = shallowRef<StopJump>();
const syncDriver = new SyncDriver({
  post: msg => spread.value?.post(msg),
  stopHostPlayers: () => { pauseHostMedia(); linePlayer.value?.clear(); },
  stopLinePlayer: pauseHostMedia,
  playClip: clipId => {
    const line = untimedLine;
    if (line?.clip_id === clipId) linePlayer.value?.play(props.apiBase + line.audio_url, line.speaker_name);
  },
  fetchIndex: () => loadSyncIndex(),
  setMuted: muted => { siteMuted.value = muted; },
  changed: state => { stopJump.value = keepJump(stopJump.value, state); syncState.value = state; },
});
watch(siteMuted, muted => syncDriver.dispatch({ type: 'MUTE', muted }), { immediate: true, flush: 'sync' });
watch(siteMix, mix => syncDriver.dispatch({ type: 'MIX', mix }), { immediate: true, flush: 'sync' });
const viewerTransport = new ViewerTransport({
  state: () => syncState.value, index: () => syncIndex.value, dispatch: event => syncDriver.dispatch(event),
  // The same half page as the screenplay player's rewind, from the sheet the line is on (it may not be the open one).
  paperRewind: async (clipId, signal) => {
    const bound = page.value;
    if (tableView.value || !bound) return undefined;
    if (!boundedPaper.value) return physicalDocument.value?.rewindTarget(clipId)?.line.clip_id;
    let source = sourcePageForClip(clipId)?.page;
    if (!source || !playbackPapers.has(source)) {
      const paper = await readScreenplayPaper({ token: bound.token, snapshot: bound.snapshot, showEvents: showEvents.value }, props.apiBase, signal, { clipId });
      source = paperBatch(paper); playbackPapers.set(source, paper);
    }
    return (await rewindPaper({ clip_id: clipId } as TranscriptLine, source, signal))?.line.clip_id;
  },
});
const transportState = computed(() => viewerTransportState(syncState.value, syncIndex.value?.token === page.value?.token ? syncIndex.value : undefined));
watch(syncOn, on => { if (!on) viewerTransport.cancel(); }, { flush: 'sync' });
/** Close or Retry remount or remove the dock; keep keyboard focus on a control, not the body. */
function closeSync() {
  syncDriver.dispatch({ type: 'LEAVE' });
  void nextTick(() => syncToggle.value?.focus({ preventScroll: true }));
}
function retrySync() {
  syncDriver.dispatch({ type: 'RETRY' });
  void nextTick(() => spread.value?.focusControls());
}
function toggleSync() {
  if (syncOn.value) syncDriver.dispatch({ type: 'LEAVE' });
  else if (syncAvailable.value) syncDriver.dispatch({ type: 'ENTER', demo: syncDemo.value!, watchable: true });
}
const currentIndex = () => syncIndex.value?.token === page.value?.token ? syncIndex.value : undefined;
function syncLine(line: TranscriptLine) {
  viewerTransport.cancel();
  const target = lineSeekTarget(line, currentIndex());
  if (target) { syncDriver.dispatch({ type: 'SEEK', demo: line.demo_id, t: target.t, follow: target.follow, line: true }); return; }
  untimedLine = line;
  syncDriver.dispatch({ type: 'UNTIMED', demo: line.demo_id, clipId: line.clip_id });
}
// Players' names: their profile in a new tab, or spectate while the viewer is open (player-name-clicks.ts).
// The home page's recent lines are not this page: their names stay ordinary links.
if (props.source !== 'recent') provide(nameClicksKey, { open: syncOn, playLine, timed: line => !!lineSeekTarget(line, currentIndex()),
  follow: steamId => syncDriver.dispatch({ type: 'FOLLOW', steamId }) });
/** A Contents stop was chosen: with the viewer open, seek the demo there too (sync-stop.ts). */
function syncStop(stop: Stop) {
  viewerTransport.cancel();
  if (!syncState.value.intent) return;
  stopJump.value = { stop, t: null, before: syncState.value.intent.t };
  seekStop();
}
/** Stops count entries in the paper's own order: without the same entries in the document, there is no time. */
const paperMoments = computed(() => {
  const index = syncIndex.value;
  return index && index.token === page.value?.token && index.moments.length === paperPage.value?.totalEntries ? index.moments : undefined;
});
/** With the viewer open, the stop the demo is at: its place in the book's contents. */
const demoStop = computed(() => paperMoments.value && stopAt(physicalDocument.value?.bookContents ?? [], paperMoments.value, syncState.value, stopJump.value));
function seekStop() {
  const jump = stopJump.value, index = syncIndex.value, demo = syncState.value.intent?.demo;
  if (!jump || jump.t !== null || !demo || !index || index.token !== page.value?.token) return;
  const t = paperMoments.value?.[jump.stop.entryIndex] ?? null;
  stopJump.value = t === null ? undefined : { ...jump, t };
  if (t !== null) syncDriver.dispatch({ type: 'SEEK', demo, t, line: false });
}
watch(syncIndex, seekStop);
// The highlight is found by demo time, never by clip id, and only from the page's current token.
const syncClipId = computed(() => {
  const state = syncState.value, index = syncIndex.value, shown = state.display;
  if (state.phase === 'OFF' || state.stopped !== null || !state.intent || !index || !shown || shown.demo !== state.intent.demo ||
    index.token !== page.value?.token) return undefined;
  const line = lineAt(index, state.intent.demo, shown.t);
  return line && !jumpHides(stopJump.value, state, line.start) ? line.clip_id : undefined;
});
let revealTimer: ReturnType<typeof setTimeout> | undefined;
/** The reader scrolled (smoothly) to a chosen stop: with the dock open, finish that scroll now and clear the dock. */
function stopShown(node: Element) {
  if (!syncOn.value || spread.value?.holds(true)) return;
  node.scrollIntoView({ block: 'center', behavior: 'instant' });
  void spread.value?.reveal(node);
}
watch(syncClipId, async clipId => {
  if (!clipId) return;
  await nextTick();
  if (syncClipId.value !== clipId || spread.value?.holds(false)) return;
  // The paper reader follows its playing-clip-id itself; the table scrolls here.
  if (tableView.value) Array.from(reader.value?.querySelectorAll<HTMLElement>('[data-clip-id]') ?? [])
    .find(node => node.dataset.clipId === clipId)?.scrollIntoView({ block: 'nearest' });
  // After that (possibly smooth) scroll settles, make sure the viewer does not cover the line.
  clearTimeout(revealTimer);
  revealTimer = setTimeout(() => { if (syncClipId.value === clipId) spread.value?.reveal(); }, 400);
});
watch(syncDemo, demo => {
  watchRequest?.abort(); watchRequest = undefined;
  if (!demo) return;
  if (watchableId.value && watchableId.value !== demo) watchableId.value = undefined;
  const controller = watchRequest = new AbortController();
  // The operator's switch comes from the session list (watch-link.ts), the demo's URL from its record.
  const record = fetch(props.apiBase + '/api/demos/' + demo, { signal: controller.signal, cache: 'no-store' })
    .then(response => response.ok ? response.json() : undefined);
  Promise.all([watchLinkEnabled(props.apiBase), record])
    .then(([switchOn, value]) => { if (watchRequest === controller) watchableId.value = switchOn && watchableDemo(demo, value, watchHref) ? demo : undefined; })
    .catch(() => {});
}, { immediate: true });
// A different demo, or leaving the demo screenplay, leaves the synced view.
watch([() => effectiveFilters.value.demoId, () => props.actorSides, () => props.source], () => {
  if (syncOn.value) syncDriver.dispatch({ type: 'LEAVE' });
});
// The page refetched its screenplay data (its own 409/410, a reload): refresh the index.
watch([() => page.value?.token, () => syncState.value.phase], ([token]) => {
  if (syncOn.value && token && token !== syncToken) syncDriver.dispatch({ type: 'DATA_REFETCHED' });
});
watch(continuePlayback, value => playback.setContinue(value), { flush: 'sync' });
watch(tableView, () => { playback.stop(); linePlayer.value?.clear(); }, { flush: 'sync' });
let request: AbortController | undefined;
let renderRequest: AbortController | undefined;
let active: HTMLAudioElement | undefined;
const words = computed(() =>
  readerEntries.value.flatMap((entry) => entry.type === "voice" ? [entry.line] : [])
  .flatMap((line) =>
    line.words.map((word) => ({
      clip_id: line.clip_id,
      word_index: word.word_index,
      text: word.text,
      speaker: line.speaker_name,
      steamId: line.steam_id,
      cuttable: exactSeconds(word) !== null,
      order: [
        line.recorded_at ?? "9999",
        line.demo_id,
        String(line.demo_time_ms ?? Number.MAX_SAFE_INTEGER).padStart(16, "0"),
        String(line.source_ordinal ?? 0).padStart(16, "0"),
        line.clip_id,
        String(word.word_index).padStart(12, "0"),
      ].join("|"),
    })),
  ),
);
const selectionText = computed(() =>
  [...selected.value.values()]
    .sort((a, b) => (a.order ?? "").localeCompare(b.order ?? ""))
    .map((word) => word.text)
    .join(" "),
);
function clearPreview() {
  if (preview.value) URL.revokeObjectURL(preview.value);
  preview.value = "";
}
function cancelRender() {
  renderRequest?.abort();
  rendering.value = false;
  clearPreview();
}
function clearSelection() {
  cancelRender();
  selected.value = new Map();
  anchor.value = "";
}
function addWords(values: ReaderWord[], replace = false) {
  cancelRender();
  const next = new Map(replace ? [] : selected.value);
  for (const word of values)
    next.set(wordKey(word.clip_id, word.word_index), word);
  if (next.size > 1000) {
    error.value =
      "Choose at most 1,000 words (and 120 seconds of audio) per download.";
    return;
  }
  selected.value = next;
  error.value = "";
}
function caretAt(event: PointerEvent) {
  if (document.caretPositionFromPoint) {
    const caret = document.caretPositionFromPoint(event.clientX, event.clientY);
    return caret && { node: caret.offsetNode, offset: caret.offset };
  }
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  return range && { node: range.startContainer, offset: range.startOffset };
}
let mouseDrag: AbortController | undefined;
function startWordDrag(start: PointerEvent) {
  mouseDrag?.abort();
  const root = reader.value;
  if (!selectionMode.value || !root || start.pointerType !== "mouse" || start.button !== 0 ||
      start.ctrlKey || start.metaKey || start.shiftKey || start.altKey ||
      !(start.target instanceof Element) || !start.target.closest("[data-word-key]")) return;
  const anchor = caretAt(start);
  if (!anchor || !root.contains(anchor.node)) return;
  // Focusable word controls can suppress native text dragging. Keep a real
  // document selection so clipboard, reverse drags and audio share one range.
  const drag = new AbortController();
  mouseDrag = drag;
  const options = { signal: drag.signal };
  const stop = () => drag.abort();
  document.addEventListener("pointermove", event => {
    if (event.pointerId !== start.pointerId) return;
    if (!(event.buttons & 1)) return stop();
    if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 4) return;
    const end = caretAt(event);
    if (end && root.contains(end.node) && root.contains(anchor.node)) {
      window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, end.node, end.offset);
    }
  }, options);
  document.addEventListener("pointerup", event => {
    if (event.pointerId !== start.pointerId) return;
    if (event.target instanceof Node && !root.contains(event.target)) captureSelection(event);
    stop();
  }, options);
  document.addEventListener("pointercancel", stop, options);
  window.addEventListener("blur", stop, options);
}
function captureSelection(event: MouseEvent | TouchEvent | KeyboardEvent) {
  if (!selectionMode.value) return;
  if (event instanceof MouseEvent && (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey)) return;
  const native = window.getSelection();
  if (!reader.value || !native?.rangeCount || native.isCollapsed) return;
  const range = native.getRangeAt(0);
  const keys = new Set(selectedFromRange(reader.value, range));
  const picked = words.value.filter(word => keys.has(wordKey(word.clip_id, word.word_index)));
  if (!picked.length) return;
  addWords(picked, true);
}
async function addExcerpt(picked: ReaderWord[], origin: DOMRect) {
  if (!page.value) return;
  if (picked.length > 1000) return toast.error("Select up to 1,000 words");
  if (picked.some(word => !word.cuttable)) {
    return toast.error("This cut has an untimed word. Click its line to add the full recording.");
  }
  picked.sort((a, b) => (a.order ?? "").localeCompare(b.order ?? ""));
  const participants = new Map<string, CartSpeaker>();
  for (const word of picked) {
    const key = word.steamId ?? ('unresolved:' + (word.speaker || word.clip_id));
    if (!participants.has(key)) participants.set(key, {
      steam_id: word.steamId ?? null, speaker_name: word.speaker || "Unknown speaker",
    });
  }
  const speakers = [...participants.values()];
  const { demoId, day, steamId, sides } = (page.value.scope ?? effectiveFilters.value) as TranscriptFilters & { sides?: boolean };
  prepareCartFeedback();
  const result = await addCartExcerpt({
    scope: { demoId, day, steamId, ...(steamId && sides === true ? { sides: true } : {}) },
    snapshot: page.value.snapshot,
    words: picked.map(({ clip_id, word_index }) => ({ clip_id, word_index })),
    speakers,
    steam_id: speakers.length === 1 ? speakers[0].steam_id : null,
    speaker_name: speakers.length === 1 ? speakers[0].speaker_name : "Multiple",
    transcript: picked.map(w => w.text).join(" "),
  });
  confirmCart(result, origin, "Added selected dialogue to cart");
}
function onPlay(event: Event) {
  const player = event.target as HTMLAudioElement;
  if (player.paused) return; // Ignore queued play events from an already stopped legacy player.
  if (syncOn.value) syncDriver.dispatch({ type: 'PAUSE' }); // Never double audio.
  playback.stop();
  document.querySelectorAll("audio").forEach((audio) => {
    if (audio !== player) audio.pause();
  });
  active = player;
}
function seek(line: TranscriptLine, word: TranscriptWord, event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (event.detail > 0 && !window.getSelection()?.isCollapsed) return;
  if (syncOn.value) {
    const t = wordSeekTarget(line, word, currentIndex());
    viewerTransport.cancel();
    if (t === null) syncLine(line); else syncDriver.dispatch({ type: 'SEEK', demo: line.demo_id, t, line: false });
    return;
  }
  const seconds = exactSeconds(word);
  // The inspector's explicit "Play from word" action keeps its precise meaning.
  if (playbackMode.value && page.value) {
    if (seconds !== null) playback.play(line, sourcePageForClip(line.clip_id)?.page ?? page.value, seconds);
    return;
  }
  playback.stop();
  if (seconds !== null)
    linePlayer.value?.play(
      props.apiBase + line.audio_url,
      line.speaker_name,
      seconds,
    );
}
function choose(line: TranscriptLine, word: TranscriptWord, extend: boolean) {
  const key = wordKey(line.clip_id, word.word_index);
  window.getSelection()?.removeAllRanges();
  if (extend && anchor.value) {
    addWords(inclusiveRange(words.value, anchor.value, key));
    return;
  }
  cancelRender();
  const next = new Map(selected.value);
  if (next.has(key)) next.delete(key);
  else if (next.size < 1000) {
    const item = words.value.find(
      (item) => wordKey(item.clip_id, item.word_index) === key,
    );
    if (item) next.set(key, item);
  } else error.value = "Choose at most 1,000 words per download.";
  selected.value = next;
  anchor.value = key;
}
function playLine(line: TranscriptLine) {
  if (syncOn.value) { syncLine(line); return; }
  if (playbackMode.value && page.value) { playback.play(line, sourcePageForClip(line.clip_id)?.page ?? page.value); return; }
  playback.stop();
  linePlayer.value?.play(props.apiBase + line.audio_url, line.speaker_name);
}
function pageFilters(cursor: string): TranscriptFilters {
  return transcriptPageFilters(effectiveFilters.value, page.value!.token, cursor, tableView.value ? "table" : "screenplay");
}
function changeEvents() {
  playback.stop();
  try { localStorage.setItem(eventPreferenceKey, showEvents.value ? "1" : "0"); } catch { /* Storage can be disabled. */ }
  // Cursor and signed token bind the old query. Keep only the original scope.
  const bound = page.value?.scope as Partial<TranscriptFilters> | undefined;
  const scope: TranscriptFilters = {};
  for (const key of ["demoId", "day", "steamId"] as const) {
    const value = effectiveFilters.value[key] ?? bound?.[key];
    if (value) scope[key] = value;
  }
  if (effectiveFilters.value.clipId) scope.clipId = effectiveFilters.value.clipId;
  scope.highlightSteamId = effectiveFilters.value.highlightSteamId;
  scope.view = tableView.value ? "table" : "screenplay";
  localFilters.value = scope;
  clearSelection();
  page.value = undefined;
  void load();
}
function navigate(event: MouseEvent, cursor: string) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  playback.stop();
  active?.pause();
  linePlayer.value?.clear();
  if (props.source === "recent" || localFilters.value) {
    localFilters.value = pageFilters(cursor);
    void load();
  } else emit("navigate", pageFilters(cursor));
}
async function load() {
  scopeGeneration.value++;
  physicalDemand = undefined; paperReader?.cancel(); paperReader = undefined; paperPage.value = undefined;
  physicalAnchor.value = undefined; physicalPreview.value = false;
  sourceBatches.clear(); rootBatch = undefined; orderedEntries.value = []; pendingPhysicalClip.value = undefined;
  physicalEntries.value = []; physicalFailed.value = false;
  physicalRetryPending.value = false; physicalRetryPrompt.value = false;
  physicalComplete.value = false;
  credits.value = undefined;
  creditsFailed.value = false;
  creditsBusy.value = false;
  playback.stop();
  request?.abort();
  request = new AbortController();
  const signal = request.signal;
  busy.value = true;
  loadFailed.value = false;
  error.value = "";
  active?.pause();
  linePlayer.value?.clear();
  if (
    !effectiveFilters.value.token ||
    effectiveFilters.value.token !== page.value?.token
  )
    clearSelection();
  const expectedSnapshot = effectiveFilters.value.token && effectiveFilters.value.token === page.value?.token ? page.value.snapshot : undefined;
  page.value = undefined;
  try {
    if (
      !effectiveFilters.value.demoId &&
      !effectiveFilters.value.day &&
      !effectiveFilters.value.steamId &&
      !effectiveFilters.value.token
    ) {
      page.value = undefined;
      return;
    }
    if (boundedPaper.value) {
      const {token, demoId, steamId, clipId} = effectiveFilters.value;
      const initial = await readScreenplayPaper({token, snapshot: expectedSnapshot, demoId, steamId, showEvents: showEvents.value, adjacent: !!steamId && !clipId, contents: true},
        props.apiBase, signal, clipId ? {clipId} : {page: 1});
      if (signal.aborted) return;
      page.value = paperBatch(initial);
      if (clipId) { page.value.located_clip_id = clipId; pendingPhysicalClip.value = clipId; }
      await preparePhysical(page.value, request!, initial);
      return;
    }
    const params = transcriptQuery(effectiveFilters.value);
    params.set("limit", "100");
    if (compactDemo.value) params.set("projection", "compact");
    if (props.source !== "recent") params.set("showEvents", showEvents.value ? "1" : "0");
    const endpoint =
      props.source === "recent"
        ? "/api/speakers/" + props.filters.steamId + "/voice"
        : "/api/screenplay";
    const response = await fetch(props.apiBase + endpoint + "?" + params, {
      signal,
    });
    if (!response.ok)
      throw new Error(
        (await response.json()).error || "Could not load transcript.",
      );
    const next: ScreenplayPage = await response.json();
    if (signal.aborted) return;
    if (typeof next.token !== 'string' || typeof next.snapshot !== 'string' || !Array.isArray(next.lines) ||
      (next.entries !== undefined && !Array.isArray(next.entries)) || (next.next !== null && typeof next.next !== 'string') ||
      (effectiveFilters.value.token && next.token !== effectiveFilters.value.token) ||
      (expectedSnapshot && next.snapshot !== expectedSnapshot)) throw new Error('Signed scope mismatch');
    if (!tableView.value && props.source === 'screenplay') {
      const initial = entriesFor(next);
      if (initial.length > 100_000 || JSON.stringify(initial).length * 2 > 32 * 1024 * 1024) throw new Error('Reader resource limit');
    }
    page.value = next;
    if (compactDemo.value && !params.has("projection")) { void load(); return; }
    if (!tableView.value && props.source === 'screenplay') {
      physicalEntries.value = entriesFor(next); orderedEntries.value = physicalEntries.value;
      registerBatch(next, effectiveFilters.value.cursor);
      physicalPreview.value = !!next.previous || (next.page_index ?? 0) > 0;
      if (next.previous || (next.page_index ?? 0) > 0) {
        const first = physicalEntries.value.find(entry => entry.type !== 'event' || (showEvents.value && eventAction(entry.event)));
        physicalAnchor.value = first ? readerEntryKey(first) : undefined;
      }
      void preparePhysical(next, request!);
    }
    if (next.located_clip_id) {
      await nextTick();
      if (signal.aborted) return;
      await locateClip();
    }
  } catch (cause) {
    if (!signal.aborted) {
      page.value = undefined;
      loadFailed.value = true;
      error.value = props.source === "recent" ? "Couldn’t load this transcript." : props.actorSides ? "Couldn’t load the actor sides." : "Couldn’t load the screenplay.";
    }
  } finally {
    if (!signal.aborted) busy.value = false;
  }
}
async function renderSelection() {
  if (!page.value || !selected.value.size) return;
  cancelRender();
  const controller = new AbortController();
  renderRequest = controller;
  rendering.value = true;
  error.value = "";
  try {
    const response = await fetch(props.apiBase + "/api/transcript/selection", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: page.value.token,
        words: [...selected.value.values()].map(({ clip_id, word_index }) => ({
          clip_id,
          word_index,
        })),
        download: false,
      }),
    });
    if (!response.ok)
      throw new Error(
        (await response.json()).error || "Could not render selected words.",
      );
    const blob = await response.blob();
    if (!controller.signal.aborted) preview.value = URL.createObjectURL(blob);
  } catch (cause) {
    if (!controller.signal.aborted) error.value = (cause as Error).message;
  } finally {
    if (!controller.signal.aborted) rendering.value = false;
  }
}
watch(tableView, () => {
  if (!page.value) return;
  localFilters.value = { ...effectiveFilters.value, token: page.value.token };
  void load();
});
watch(
  () => JSON.stringify([props.filters, props.source, props.apiBase, props.actorSides]),
  () => {
    localFilters.value = undefined;
    tableView.value = props.filters.view === "table";
    void load();
  },
  { immediate: true },
);
const lifecycle = new AbortController();
onMounted(() => {
  const options = { signal: lifecycle.signal };
  window.addEventListener('hashchange', () => playback.stop(), options);
  window.addEventListener('popstate', () => playback.stop(), options);
  window.addEventListener('pagehide', () => { playback.stop(); syncDriver.dispatch({ type: 'LEAVE' }); }, options);
  document.addEventListener('visibilitychange', () => {
    syncDriver.dispatch({ type: document.hidden ? 'HIDDEN' : 'VISIBLE' });
    if (document.hidden) playback.hidden();
    syncBackgroundDemand();
  }, options);
  // Also stop when another native player elsewhere in the portal starts.
  document.addEventListener('play', event => {
    if (event.target instanceof HTMLMediaElement && !event.target.paused) playback.stop();
  }, { ...options, capture: true });
});
onBeforeUnmount(() => {
  lifecycle.abort();
  syncDriver.dispatch({ type: 'LEAVE' });
  indexRequest?.abort(); watchRequest?.abort(); clearTimeout(revealTimer);
  playback.stop();
  mouseDrag?.abort();
  request?.abort(); paperReader?.cancel();
  renderRequest?.abort();
  active?.pause();
  clearPreview();
});
</script>
<template>
  <section
    class="transcript-reader"
    :aria-labelledby="headingId"
    :aria-busy="busy"
  >
    <p v-if="effectiveFilters.day">Archive interval: <ArchiveInterval :day="effectiveFilters.day" /></p>
    <header>
      <div class="transcript-title">
      <h2 :id="headingId" :class="{ 'sr-only': source === 'screenplay' && ((!title && !actorSides) || (actorSides && !tableView)) }">
        {{ title || (actorSides ? "Actor sides" : source === "recent" ? "Most recent voice lines" : "Session transcript") }}
      </h2>
        <button v-if="source === 'recent'" type="button" class="transcript-help" :popovertarget="headingId + '-help'" aria-label="Transcript help">?</button>
        <div popover :id="headingId + '-help'" class="transcript-help-content">
          <p v-if="playbackMode">Click spoken dialogue to play the full clip. In the screenplay, Tab enters the timeline; Up and Down move between entries, Home and End move to its boundaries, and Enter or Space plays dialogue. Continue plays the following clips after a short pause. Playback pauses when this tab is hidden.</p>
          <p v-else>Tab to a line. Use the arrow keys to move between words, or Home and End to jump to either end. Enter plays a timed word. Space selects it and Shift+Space extends the selection.</p>
          <p v-if="!tableView && source !== 'recent'">In Line mode, click dialogue to toggle it in the cart. In Words mode, select words or drag across lines, then choose Add Selection to Cart. Right-click a line or press Shift+F10 for details.</p>
          <label v-if="!tableView && source !== 'recent'" class="reader-choice"><input type="checkbox" :checked="!fitPage" @change="fitPage = !($event.target as HTMLInputElement).checked">Readable width</label>
        </div>
      </div>
      <div v-if="source !== 'recent'" class="transcript-view-tools" :class="{ 'is-demo': mayWatch }">
        <select class="reader-format-select" aria-label="Transcript format" v-model="tableView"><option :value="false">Screenplay</option><option :value="true">Table</option></select>
        <select class="reader-mode-select" aria-label="Selection" v-model="interactionMode"><option value="playback">Playback</option><option value="line">Line</option><option value="words">Words</option></select>
        <label v-if="playbackMode" class="reader-choice reader-desktop-toggle"><input type="checkbox" v-model="continuePlayback">Continue</label>
        <button v-if="playbackMode" type="button" class="reader-icon-toggle reader-mobile-continue" aria-label="Continue playback" title="Continue playback" :aria-pressed="continuePlayback" @click="continuePlayback = !continuePlayback"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 8h13l-3-3m3 3-3 3M20 16H7l3 3m-3-3 3-3" /></svg></button><span v-else class="reader-mobile-continue" aria-hidden="true"></span>
        <label class="reader-choice reader-desktop-toggle"><input type="checkbox" v-model="showEvents" @change="changeEvents">Player Events</label>
        <button type="button" class="reader-icon-toggle reader-mobile-events" aria-label="Player events" title="Player events" :aria-pressed="showEvents" @click="showEvents = !showEvents; changeEvents()"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 6h11M9 12h11M9 18h11M3 6h1M3 12h1M3 18h1" /></svg></button>
        <TranscriptDownload v-if="page && !emptySides" :format="tableView ? 'csv' : 'pdf'" :token="page.token" :snapshot="page.snapshot" :show-events="showEvents" :api-base="apiBase"
          :document="!tableView && physicalComplete && completedEvents === showEvents ? {entries: orderedEntries, scope: page.scope, token: page.token, snapshot: page.snapshot, expires: page.expires} : undefined"
          :document-pending="!tableView && documentFlight?.token === page.token && documentFlight?.snapshot === page.snapshot && documentFlight?.showEvents === showEvents ? documentFlight.promise : undefined"
          :reader-layout="!tableView ? readerLayoutForExport : undefined" :prepared-pdf-url="paperDownload"
          :title="title || (actorSides ? 'Actor sides' : '')" :actor-sides="actorSides"
          :featured-steam-id="actorSides ? filters.steamId : undefined" :disabled="busy" @busy="setExportBusy" />
        <button type="button" class="transcript-help" :popovertarget="headingId + '-help'" aria-label="Transcript help" title="Transcript help">?</button>
        <ScreenplayStopsMenu v-if="!tableView" :reader="physicalDocument" :contents="paperPage?.contents" :at="demoStop" :reserve="boundedPaper && showEvents && !!effectiveFilters.demoId && !paperPage?.contents" />
        <button v-if="syncAvailable || syncOn" type="button" ref="syncToggle" class="reader-sync-toggle" :aria-pressed="syncOn" @click="toggleSync">Watch</button>
      </div>
    </header>
    <ReaderSpread ref="spread" :open="syncOn" :demo="syncState.intent?.demo" :mount="syncState.mount" :phase="syncState.phase" :following="!!syncState.intent?.follow"
      :transport="transportState" :table="tableView || source === 'recent'" :fit-page="fitPage" :clip-id="syncClipId" :balance="syncState.mix.known"
      @message="syncDriver.receive($event)" @bad="syncDriver.dispatch({ type: 'BAD_MESSAGE' })"
      @first="viewerTransport.first()" @rewind="viewerTransport.rewind()" @toggle="viewerTransport.toggle()" @stop="viewerTransport.stop()"
      @unfollow="syncDriver.dispatch({ type: 'FOLLOW', steamId: null })" @retry="retrySync" @close="closeSync">
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <button v-if="loadFailed" type="button" :disabled="busy" @click="load">Try again</button>
    <p v-if="busy" role="status">Loading transcript…</p>
    <template v-if="page">
      <p
        v-if="page.events_available === false && source !== 'recent'"
        class="hint"
      >
        Player events are unavailable for this catalog. Recorded dialogue and
        available text chat are shown.
      </p>

      <aside v-if="selected.size" class="transcript-selection" aria-label="Selected audio">
        <span>{{ selected.size }} selected {{ selected.size === 1 ? "word" : "words" }}</span>
        <button type="button" @click="addExcerpt([...selected.values()], ($event.currentTarget as HTMLElement).getBoundingClientRect())">Add Selection to Cart</button>
        <button type="button" aria-label="Preview edited selection" :disabled="rendering || busy" @click="renderSelection">{{ rendering ? "Preparing…" : "Preview" }}</button>
        <button type="button" aria-label="Clear selection" @click="clearSelection">Clear</button>
        <span class="sr-only transcript-selection-text">{{ selectionText }}</span>
        <a v-if="preview" :href="preview" download="edited-selection.wav">Download edited selection WAV</a>
        <audio
          v-if="preview"
          controls
          :src="preview"
          :muted="siteMuted"
          @volumechange="syncNativeMute"
          @play="onPlay"
          aria-label="Preview edited selection"
        ></audio>
      </aside>
      <div
        ref="reader"
        class="transcript-lines"
        @pointerdown="startWordDrag"
        @mouseup="captureSelection"
        @touchend="captureSelection"
        @keyup.shift="captureSelection"
      >
        <component
          :is="compactDemo ? CompactDemoTable : VoiceLineTable"
          v-if="tableView || source === 'recent'"
          :highlight-clip-id="syncOn && syncClipId ? syncClipId : page.located_clip_id"
          :highlight-steam-id="effectiveFilters.highlightSteamId"
          :lines="page.lines"
          :entries="source === 'recent' ? undefined : entries"
          :api-base="apiBase"
          :label="
            source === 'recent'
              ? 'Most recent voice lines'
              : 'Transcript metadata'
          "
          @play="playLine"
          ><template #words="{ line }"
            ><span v-if="playbackMode">{{ line.transcript }}</span><TranscriptWords v-else
              :line="line"
              :api-base="apiBase"
              :selected="selectedKeys"
              :selection-mode="selectionMode"
              @play="(word, event) => seek(line, word, event)"
              @choose="(word, extend) => choose(line, word, extend)"
          /></template>
          <template #actions="{ line }"
            ><CartToggle
              :clip="{
                clip_id: line.clip_id,
                snapshot: page.snapshot,
                speaker_name: line.speaker_name,
                steam_id: line.steam_id,
                transcript: line.transcript,
              }"
              :disabled="!line.audio_url"
          /></template>
        </component>
        <div v-else>
          <div v-if="creditsDemo && !boundedPaper" class="screenplay-credits-status" :aria-busy="creditsBusy">
            <p v-if="creditsBusy" role="status">Loading screenplay…</p>
            <template v-if="creditsFailed">
              <p role="alert">Couldn’t load the title and cast.</p>
              <button type="button" @click="loadCredits">Retry title and cast</button>
            </template>
          </div>
          <div class="physical-preparation" aria-live="polite">
            <span v-if="physicalFailed" role="alert">{{ actorSides ? 'Couldn’t load the actor sides.' : 'Couldn’t load the screenplay.' }}</span>
            <button v-if="physicalFailed" type="button" @click="retryPhysical">Try again</button>
          </div>
          <div v-if="physicalRetryPrompt" class="physical-preparation" role="status">
            More pages couldn’t load. <button type="button" @click="retryPhysicalStream">Retry loading pages</button>
          </div>
          <div aria-label="Screenplay dialogue">
        <ScreenplayDocument v-if="!emptySides && !physicalFailed && (boundedPaper ? paperPage : !creditsDemo || credits)"
          ref="physicalDocument" :key="scopeGeneration"
          :entries="physicalEntries" :physical-page="paperPage" :page-busy="paperBusy" @request-page="loadPaper({ page: $event })" @request-clip="loadPaper({ clipId: $event })" :preview="physicalPreview" :anchor-entry-key="physicalAnchor" :complete="physicalComplete && !creditsBusy && !creditsFailed"
          :title="title || (actorSides ? 'Actor sides' : '')" :credits="credits"
          :holds="chosen => !!spread?.holds(chosen)" :compact-contents="syncOn" :actor-sides="actorSides" :show-events="showEvents" :fit-page="fitPage" :full-demo-timeline="!!creditsDemo"
          @ready="physicalLayoutReady"
          @more="physicalMore"
          :highlight-clip-id="page.located_clip_id"
          :highlight-steam-id="effectiveFilters.highlightSteamId"
          :api-base="apiBase"
          :selected="selectedKeys"
          :selection-mode="selectionMode"
          :playback-mode="playbackMode"
          :playing-clip-id="syncOn ? syncClipId : playbackState.status === 'playing' ? playbackState.line?.clip_id : undefined"
          :cart-line-keys="cartLineKeys"
          :snapshot="page.snapshot"
          :featured-steam-id="actorSides ? filters.steamId : undefined"
          @play="playLine"
          @play-word="seek"
          @choose="choose"
          @add-line="addLine"
          :demo-stop="demoStop" @stop="syncStop" @stop-shown="stopShown"
        />
          </div>
        </div>
      </div>
      <LinePlayer ref="linePlayer" @play="onPlay" />
      <p v-if="emptySides" class="empty">No dialogue with these filters.</p>
      <p v-else-if="!boundedPaper && !entries.length" class="empty">
        No transmissions in this transcript.
      </p>
      <TablePager v-if="tableView || source === 'recent'" :id="headingId + '-pages'" tabindex="-1" label="Transcript pages" :count="entries.length"
        :total="page.total_entries ?? (!page.previous && !page.next ? entries.length : null)"
        :offset="page.entry_offset"
        :previous-href="page.previous ? transcriptHref(pageFilters(page.previous)) : undefined"
        :next-href="page.next ? transcriptHref(pageFilters(page.next)) : undefined"
        @previous="event => page?.previous && navigate(event, page.previous)"
        @next="event => page?.next && navigate(event, page.next)" />
    </template>
    </ReaderSpread>
    <div v-if="playbackMode && playbackState.status !== 'idle'" class="playback-clearance" aria-hidden="true"></div>
    <span v-else-if="playbackMode && playbackState.message" class="sr-only" role="status">{{ playbackState.message }}</span>
    <PlaybackTransport v-if="playbackMode && playbackState.status !== 'idle'" :state="playbackState" :disabled="busy || !page"
      @first="playback.first()" @rewind="playback.rewind()" @toggle="playback.toggle()" @stop="playback.stop()" @mute="siteMuted = !siteMuted" />
  </section>
</template>
<style scoped>
.playback-clearance { height: 5rem; }
/* Watch sits at the end of the tools row so it appearing after the demo check moves nothing; the glow is a
   separate layer so only its opacity animates, and it is off while the viewer is open. It reaches 16px (10px on
   phones), which is the room Watch has on each side: it never touches a neighbour. */
/* The row is the stacking context, so the glow (z-index -1) paints under the sibling controls, never over them. */
.transcript-view-tools { isolation: isolate; }
.reader-sync-toggle { position: relative; flex: none; box-sizing: border-box; height: 34px; min-height: 34px; margin-inline-start: .5rem; padding: 0 .85rem; border-color: #e9bd5f; font-size: .9rem; line-height: 1; white-space: nowrap; }
.reader-sync-toggle::before { content: ''; position: absolute; z-index: -1; inset: -1px; border-radius: 4px; pointer-events: none;
  box-shadow: 0 0 0 2px #ffd966, 0 0 9px 4px #f6ac14, 0 0 12px 3px #f0a41f; animation: reader-sync-glow 3.6s ease-in-out infinite; }
/* The visible button is 34px; this widens the touch target to the 44px of its neighbours. */
.reader-sync-toggle::after { content: ''; position: absolute; inset: -6px -4px; }
.reader-sync-toggle:focus-visible { outline: 3px solid var(--surface-strong, #283b43); outline-offset: 4px; }
.reader-sync-toggle:focus-visible::before { animation: none; opacity: 1; }
/* Pressed has no glow to clear, so the ring sits closer and stays above the viewer panel on phones. */
.reader-sync-toggle[aria-pressed="true"]:focus-visible { outline-offset: 2px; }
@media (max-width: 600px) { .reader-sync-toggle::before { box-shadow: 0 0 0 2px #ffd966, 0 0 6px 3px #f6ac14; } }
.reader-sync-toggle[aria-pressed="true"] { background: var(--surface-strong, #283b43); border-color: var(--surface-strong, #283b43); color: #fff; }
.reader-sync-toggle[aria-pressed="true"]::before { display: none; }
@keyframes reader-sync-glow { 0%, 100% { opacity: .7; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .reader-sync-toggle::before { animation: none; opacity: .9; } }
@media print { .playback-clearance, .reader-sync-toggle { display: none; } }
</style>
