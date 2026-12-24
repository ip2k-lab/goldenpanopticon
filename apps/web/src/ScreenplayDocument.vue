<script setup lang="ts">
import { requirePublicOrigin } from "./public-origin";
import { computed, ref, shallowRef, watch, nextTick, onServerPrefetch, onBeforeUnmount } from "vue";
import ScreenplayInspector from "./ScreenplayInspector.vue";
import { physicalRewindTarget } from "./screenplay-rewind";
import type { ScreenplayPaperPage } from "./screenplay-reader-stream";
import { readerEntryKey } from "./screenplay-reader-stream";
import ScreenplayFragment from "./ScreenplayFragment.vue";
import ScreenplayContents from "./ScreenplayContents.vue";
import PlayerNameLink from "./PlayerNameLink.vue";
import { useNameClicks } from "./player-name-clicks";
import { featuresPlayer, advanceScene, eventAction, type ScreenplayEntry, type SceneContext } from "./screenplay-state";
import type { ScreenplayLayout, ScreenplayPageText, PdfCredits, ScreenplayContentsItem } from "./screenplay-pdf";
import type { TranscriptLine, TranscriptWord } from "./transcript-state";
import { timeLabel } from "./transcript-state";
const props = withDefaults(
  defineProps<{
    entries: ScreenplayEntry[];
    physicalPage?: ScreenplayPaperPage;
    pageBusy?: boolean;
    highlightClipId?: string;
    anchorEntryKey?: string;
    playbackMode?: boolean;
    playingClipId?: string;
    currentPage?: number;
    fitPage?: boolean;
    title?: string;
    credits?: PdfCredits;
    actorSides?: boolean;
    fullDemoTimeline?: boolean;
    /** Contents above the page instead of beside it: the demo viewer has that room. */
    compactContents?: boolean;
    /** The page is not to be scrolled now, to the spoken line or to a place the reader `chosen`. */
    holds?: (chosen: boolean) => boolean;
    showEvents?: boolean;
    complete?: boolean;
    preview?: boolean;
    cancelled?: boolean;
    highlightSteamId?: string;
    selected: ReadonlySet<string>;
    selectionMode: boolean;
    cartLineKeys?: ReadonlySet<string>;
    snapshot?: string;
    apiBase?: string;
    featuredSteamId?: string;
    /** With the demo viewer open: the demo's place in `bookContents`. */
    demoStop?: number;
  }>(),
  { apiBase: "", title: "", showEvents: true, complete: true, fitPage: true },
);
const emit = defineEmits<{
  more: [intent: 'next' | 'end', unavailable: boolean];
  ready: [];
  requestPage: [page: number];
  requestClip: [clipId: string];
  "update:currentPage": [page: number];
  play: [line: TranscriptLine];
  playWord: [line: TranscriptLine, word: TranscriptWord, event: MouseEvent];
  choose: [line: TranscriptLine, word: TranscriptWord, extend: boolean];
  addLine: [line: TranscriptLine, event: MouseEvent];
  stop: [item: ScreenplayContentsItem];
  stopShown: [node: Element];
}>();
// Server rendering uses the same font and plan; it emits the complete document
// because physical navigation and FontFace are browser capabilities.
const serverRendering = import.meta.env.SSR;
const layout = shallowRef<ScreenplayLayout>();
const finalizePages = shallowRef<typeof import('./screenplay-pdf').finalizedScreenplayPages>();
const settledPages = computed(() => layout.value && finalizePages.value ? finalizePages.value(layout.value, props.complete && !preparing.value) : []);
const availablePageCount = computed(() => props.physicalPage?.totalPages ?? (props.complete && !preparing.value ? layout.value?.pages.length ?? 1 : Math.max(1, settledPages.value.length, current.value)));
const paper = shallowRef<{ width: number; height: number }>();
// Entries and layout are published together: source indices never refer to a
// newer stream batch while an older asynchronous layout is still on screen.
const laidOutEntries = shallowRef<ScreenplayEntry[]>([]);
const current = ref(1);
const pendingClip = ref<string>();
let manualPage = false;
let pendingNext = false, pendingEnd = false, pendingPageFocus = false;
const workspace = ref<HTMLElement>();
const preparing = ref(false), failed = ref(false);
const formatRequest = new AbortController();
// Actor-sides headings and contents dates read in the viewer's zone; the
// downloaded PDF of a fallback layout is drawn from these same pages.
const viewerZone = serverRendering ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone;
let contentsPublication: string | undefined;
// One map has nothing to choose between: the page keeps the room.
const contents = computed(() => {
  const items = serverRendering || props.preview ? [] : layout.value?.contents ?? [];
  return items.filter(item => item.kind === 'map').length > 1 ? items : [];
});
/** Every stop of the whole book, whatever the Contents box shows: the toolbar menu's list. Empty while a streamed book is still growing. */
const bookContents = computed(() => props.preview || (!props.physicalPage && (!props.complete || preparing.value)) ? [] : layout.value?.contents ?? []);
const chosenStop = shallowRef<ScreenplayContentsItem>(); // Compared by identity with the items.
// Once the demo is at another stop, the chosen one is no longer the reader's place, with the viewer closed again too.
watch(() => props.demoStop, at => { if (at !== undefined && bookContents.value[at] !== chosenStop.value) chosenStop.value = undefined; });
const narrow = ref(!serverRendering && matchMedia('(max-width: 850px)').matches);
const compact = computed(() => props.compactContents || narrow.value);
const compactOpen = ref(false);
let pendingEntry: { page: number; entryIndex: number } | undefined;
if (!serverRendering) {
  const query = matchMedia('(max-width: 850px)');
  const change = () => { narrow.value = query.matches; };
  query.addEventListener('change', change);
  onBeforeUnmount(() => query.removeEventListener('change', change));
}
/** Turn to a contents stop and bring its first fragment into view. */
function gotoStop(item: ScreenplayContentsItem) {
  chosenStop.value = item;
  compactOpen.value = false;
  turn(item.pageNumber);
  pendingEntry = { page: item.pageNumber, entryIndex: item.entryIndex };
  if (current.value === item.pageNumber) void revealPendingEntry();
  emit('stop', item);
}
async function revealPendingEntry() {
  const target = pendingEntry;
  if (!target || target.page !== current.value) return;
  pendingEntry = undefined;
  await nextTick();
  const node = Array.from(workspace.value?.querySelectorAll<HTMLElement | SVGElement>(`[data-entry-index="${target.entryIndex}"]`) ?? [])
    .find(item => item.getClientRects().length);
  if (!node) return;
  if (node.getAttribute('tabindex') !== null) node.focus({ preventScroll: true });
  if (props.holds?.(true)) return;
  node.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  emit('stopShown', node);
}
let font: Promise<Uint8Array> | undefined, browserFont: FontFace | undefined;
let revision = 0, running = false;
async function getFont() {
  if (serverRendering) {
    const nodeFs = 'node:fs/promises';
    const { readFile } = await import(/* @vite-ignore */ nodeFs);
    return new Uint8Array(await readFile(new URL('./assets/fonts/NotoSansMono-Regular.ttf', import.meta.url)));
  }
  const { default: fontUrl } = await import("./assets/fonts/NotoSansMono-Regular.ttf?url");
  const response = await fetch(fontUrl, { signal: formatRequest.signal });
  if (!response.ok) throw new Error('Font unavailable');
  const bytes = new Uint8Array(await response.arrayBuffer());
  browserFont = new FontFace('PhysicalScreenplay', bytes);
  await browserFont.load();
  formatRequest.signal.throwIfAborted();
  (document.fonts as FontFaceSet & { add(font: FontFace): void }).add(browserFont);
  return bytes;
}
async function format() {
  revision++;
  if (running) return;
  running = true; preparing.value = true; failed.value = false;
  try {
    let version: number;
    do {
      version = revision;
      const entries = props.entries;
      if (props.physicalPage) {
        await (font ??= getFont());
        if (version !== revision) continue;
        paper.value = { width: 612, height: 792 };
        const keys = new Set(props.physicalPage.entries.map(item => readerEntryKey(item.entry)));
        for (const key of focusedWords.value.keys()) if (!keys.has(key)) focusedWords.value.delete(key);
        remoteEntries.value = new Map(props.physicalPage.entries.map(item => [item.index, item.entry]));
        laidOutEntries.value = props.physicalPage.entries.map(item => item.entry);
        // Contents arrive once per publication; pages published without them
        // (playback turns) keep the book's contents.
        const known = layout.value?.contents.length && contentsPublication === props.physicalPage.publicationId ? layout.value.contents : [];
        contentsPublication = props.physicalPage.publicationId;
        layout.value = { pages: [props.physicalPage.page], contents: props.physicalPage.contents ?? known };
        current.value = props.physicalPage.page.number;
        if (pendingPageFocus) { pendingPageFocus = false; await nextTick(); Array.from(workspace.value?.querySelectorAll<HTMLElement | SVGSVGElement>('[data-screenplay-root]') ?? []).find(node => node.getClientRects().length)?.focus({ preventScroll: true }); }
        await followTarget();
        await revealPendingEntry();
        await notifyReady();
        continue;
      }
      const options = { publicOrigin: requirePublicOrigin(import.meta.env.VITE_PUBLIC_ORIGIN), title: props.title, credits: props.credits, actorSides: props.actorSides,
        featuredSteamId: props.featuredSteamId, showEvents: props.showEvents, fullDemoTimeline: props.fullDemoTimeline && !props.preview, timeZone: viewerZone };
      const formatter = await import('./screenplay-pdf');
      paper.value = formatter.paper;
      finalizePages.value = formatter.finalizedScreenplayPages;
      const next = await formatter.createScreenplayLayout(entries, await (font ??= getFont()), options, formatRequest.signal);
      if (version !== revision) continue;
      laidOutEntries.value = entries;
      layout.value = next;
      current.value = Math.max(1, Math.min(current.value, next.pages.length));
      if (!serverRendering) {
        if (pendingEnd && props.complete) { pendingEnd = false; pendingNext = false; turn(next.pages.length, pendingPageFocus, true); manualPage = true; }
        else if (pendingNext && next.pages.length > current.value) { pendingNext = false; turn(current.value + 1, pendingPageFocus, true); manualPage = true; }
        await followTarget();
        await notifyReady();
      }
    } while (version !== revision);
  } catch {
    if (!formatRequest.signal.aborted) { failed.value = true; font = undefined; layout.value = undefined; laidOutEntries.value = []; }
  } finally { running = false; preparing.value = false; }
}
watch(() => [props.entries, props.credits, props.title, props.actorSides, props.featuredSteamId, props.showEvents, props.fullDemoTimeline, props.preview, props.physicalPage], () => { void format(); }, { immediate: !serverRendering });
onServerPrefetch(format);
async function notifyReady() {
  await nextTick();
  if (!serverRendering && layout.value && !props.preview && !formatRequest.signal.aborted) emit('ready');
}
watch(() => props.preview, preview => { if (!preview) void notifyReady(); });
watch(() => props.cancelled, cancelled => { if (cancelled) formatRequest.abort(); });
const sheet = computed(() => props.physicalPage ? layout.value?.pages.find(page => page.number === current.value) : layout.value?.pages[current.value - 1]);
const remoteEntries = shallowRef(new Map<number, ScreenplayEntry>());
function entryAt(index: number) { return props.physicalPage ? remoteEntries.value.get(index) : laidOutEntries.value[index]; }
const hoveredClipId = ref<string>();
const focusedWords = ref(new Map<string, number>());
const firstFragments = computed(() => {
  const entries = new Map<number, number>(), wordStops = new Map<number, { fragment: number; wordIndex: number }>(), remembered = new Set<number>();
  sheet.value?.elements.forEach((element, index) => {
    if (element.kind !== 'text' || element.entryIndex === null || element.part === 'pageNumber') return;
    if (!entries.has(element.entryIndex)) entries.set(element.entryIndex, index);
    const focused = focusedWords.value.get(readerEntryKey(entryAt(element.entryIndex)!));
    for (const word of element.words) {
      if (!wordStops.has(element.entryIndex)) wordStops.set(element.entryIndex, { fragment: index, wordIndex: word.wordIndex });
      if (word.wordIndex === focused && !remembered.has(element.entryIndex)) {
        wordStops.set(element.entryIndex, { fragment: index, wordIndex: word.wordIndex }); remembered.add(element.entryIndex);
      }
    }
  });
  return { entries, wordStops };
});
const timelineEntryKey = computed(() => {
  const keys = Array.from(firstFragments.value.entries.keys()).map(index => readerEntryKey(entryAt(index)!));
  return keys.includes(focusedTimelineEntry.value ?? '') ? focusedTimelineEntry.value : keys[0];
});
const scenes = computed(() => {
  let context: SceneContext | undefined;
  return laidOutEntries.value.map(entry => {
    if (entry.type !== 'event' || (props.showEvents && eventAction(entry.event))) context = advanceScene(entry, context);
    return context;
  });
});
function entryFor(fragment: ScreenplayPageText) {
  return fragment.entryIndex === null || fragment.part === 'pageNumber' ? undefined : entryAt(fragment.entryIndex);
}
function lineFor(fragment: ScreenplayPageText) {
  const entry = entryFor(fragment);
  return entry?.type === 'voice' && ['speaker', 'cue', 'body', 'continuation'].includes(fragment.part) ? entry.line : undefined;
}
const wordIndexes = new WeakMap<TranscriptLine, ReadonlyMap<number, TranscriptWord>>();
const noWords = new Map<number, TranscriptWord>();
function wordsFor(fragment: ScreenplayPageText) {
  const line = lineFor(fragment);
  if (!line) return noWords;
  let index = wordIndexes.get(line);
  if (!index) { index = new Map(line.words.map(word => [word.word_index, word])); wordIndexes.set(line, index); }
  return index;
}
function profileFor(fragment: ScreenplayPageText) {
  if (fragment.part !== 'speaker') return undefined;
  const entry = entryFor(fragment);
  const id = entry?.type === 'voice' ? entry.line.steam_id : entry?.type === 'chat' ? entry.chat.steam_id : undefined;
  return id ? '#speaker/' + id : undefined;
}
function mobileProfileFor(fragment: ScreenplayPageText) {
  const profile = profileFor(fragment);
  if (profile) return profile;
  const link = sheet.value?.elements.find(item => item.kind === 'link' && item.x === fragment.x && item.y === fragment.y);
  return link?.kind === 'link' ? link.url : undefined;
}
/** The cast name a profile link of the sheet lies over. */
function castNameFor(link: { x: number; y: number }) {
  const name = sheet.value?.elements.find(item => item.kind === 'text' && item.x === link.x && item.y === link.y);
  return name?.kind === 'text' ? name.text.trim() : 'Player';
}
function mobileAvatarFor(fragment: ScreenplayPageText) {
  const id = mobileProfileFor(fragment)?.match(/#speaker\/(\d{17})$/)?.[1];
  return id ? props.physicalPage?.page.castAvatars?.find(slot => slot.steamId === id && slot.y === fragment.y) : undefined;
}
// In Playback the timeline has one Tab stop per sheet and names are not in it, so a chat entry's own
// Enter and Space do what its name does while the viewer is open, as a voice entry's play its line.
const nameClicks = useNameClicks();
const followable = (entry: ScreenplayEntry | undefined) => entry?.type === 'chat' && nameClicks?.open.value ? entry.chat.steam_id : undefined;
function fragmentLabel(fragment: ScreenplayPageText) {
  const entry = entryFor(fragment);
  if (fragment.part === 'scene') return fragment.text;
  return entry?.type === 'voice' ? `${entry.line.speaker_name}; ${timeLabel(entry.line.demo_time_ms)} from demo start; ${props.playbackMode ? 'Enter or Space plays full clip; ' : ''}Shift+F10 opens details` : props.playbackMode && fragment.part === 'speaker' && followable(entry) ? `${fragment.text}; Enter or Space follows in the demo viewer; Shift+F10 opens details` : fragment.text;
}
function rect(fragment: ScreenplayPageText) {
  const width = fragment.text.length * fragment.fontSize * .6;
  return { x: fragment.x - (fragment.align === 'center' ? width / 2 : fragment.align === 'right' ? width : 0),
    y: fragment.y + (fragment.baseline === 'top' ? 0 : -fragment.fontSize), width, height: fragment.fontSize + 3 };
}
function turn(page: number, focus = false, automatic = false) {
  if (!automatic) { manualPage = true; pendingClip.value = undefined; pendingNext = false; pendingEnd = false; pendingEntry = undefined; }
  if (props.physicalPage) {
    const target = Math.max(1, Math.min(availablePageCount.value, Math.trunc(page)));
    if (target !== current.value) { pendingPageFocus = focus; emit('requestPage', target); }
    if (focus) void nextTick(() => Array.from(workspace.value?.querySelectorAll<HTMLElement | SVGSVGElement>('[data-screenplay-root]') ?? []).find(node => node.getClientRects().length)?.focus({ preventScroll: true }));
    return;
  }
  current.value = Math.max(1, Math.min(automatic ? layout.value?.pages.length ?? 1 : availablePageCount.value, page));
  emit('update:currentPage', current.value);
  if (focus) void nextTick(() => Array.from(workspace.value?.querySelectorAll<HTMLElement | SVGSVGElement>('[data-screenplay-root]') ?? []).find(node => node.getClientRects().length)?.focus({ preventScroll: true }));
}
function nextPage(focus = false) {
  pendingPageFocus = focus;
  manualPage = true; pendingClip.value = undefined; pendingEnd = false;
  if (current.value < availablePageCount.value) turn(current.value + 1, focus);
  else if (!props.complete) pendingNext = true;
  if (!props.complete && current.value >= Math.max(1, settledPages.value.length - 1)) emit('more', 'next', pendingNext);
}
function lastPage(focus = false) {
  pendingPageFocus = focus;
  manualPage = true; pendingClip.value = undefined; pendingNext = false;
  if (props.complete || props.cancelled) turn(availablePageCount.value, focus);
  else { pendingEnd = true; emit('more', 'end', true); }
}
function pageKey(event: KeyboardEvent) {
  if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!['PageDown', 'PageUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'PageDown') nextPage(true);
  else if (event.key === 'End') lastPage(true);
  else turn(event.key === 'Home' ? 1 : current.value - 1, true);
}
function scrollIfOffscreen(target: Element) {
  const bounds = target.getBoundingClientRect();
  if (bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth) return;
  target.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
async function followTarget() {
  if (!layout.value || (manualPage && !pendingClip.value)) return;
  const clip = pendingClip.value || props.playingClipId || props.highlightClipId;
  // An unanchored opening starts on the cover. Credits and stream reflows
  // must not turn pages or move focus without an explicit navigation target.
  if (!clip && !props.anchorEntryKey) return;
  const hasClip = (page: ScreenplayLayout['pages'][number]) => page.elements.some(element => element.kind === 'text' && element.part === 'body' && (clip ? lineFor(element)?.clip_id === clip : entryFor(element) && readerEntryKey(entryFor(element)!) === props.anchorEntryKey));
  // Keep the current continued fragment when it already contains this line.
  const targetPage = sheet.value && hasClip(sheet.value) ? sheet.value : layout.value.pages.find(hasClip);
  if (!targetPage) { if (props.physicalPage && clip) emit('requestClip', clip); return; }
  turn(targetPage.number, false, true);
  await nextTick();
  const target = Array.from(workspace.value?.querySelectorAll<SVGElement>('[data-entry-key]') ?? []).find(node => node.getClientRects().length && (clip ? node.dataset.clipId === clip : node.dataset.entryKey === props.anchorEntryKey));
  if (target) {
    if (!props.playingClipId) target.focus({ preventScroll: true });
    if (!props.holds?.(!!pendingClip.value)) scrollIfOffscreen(target);
  }
}
watch(() => [props.highlightClipId, props.playingClipId, props.anchorEntryKey], (target, previous) => {
  // Pausing/stopping removes yellow without jumping back to the original deep
  // link. A new playing line or a new location is an explicit navigation target.
  if (previous && target[0] === previous[0] && target[2] === previous[2] && !target[1]) return;
  manualPage = false; pendingClip.value = undefined; void followTarget();
});
watch(() => props.currentPage, (value, previous) => { if (value !== undefined && (previous === undefined || value !== current.value)) turn(value); }, { immediate: true });
function firstBodyPage() {
  if (props.physicalPage) return 1;
  return layout.value?.pages.find(page => page.elements.some(element => element.kind === 'text' && element.part === 'body'))?.number ?? 1;
}
function gotoDialogue() { turn(firstBodyPage(), true); }
async function gotoLine(clipId: string) { manualPage = false; pendingClip.value = clipId; await followTarget(); }
function rewindTarget(clipId: string) {
  if (!layout.value || props.preview || preparing.value) return;
  if (props.physicalPage) {
    const local = new Map(props.physicalPage.entries.map((item, index) => [item.index, index]));
    const page = props.physicalPage.page;
    const dense = { pages: [{ ...page, elements: page.elements.map(element => element.kind !== 'text' ? element :
      { ...element, entryIndex: element.entryIndex === null ? null : local.get(element.entryIndex)!,
        entryIndices: element.entryIndices?.map(index => local.get(index)!) }) }] };
    return physicalRewindTarget(dense, laidOutEntries.value, clipId, current.value, 648);
  }
  return physicalRewindTarget(layout.value, laidOutEntries.value, clipId, current.value,
    paper.value ? paper.value.height - 144 : 648);
}
async function layoutForExport(entries: readonly ScreenplayEntry[], expectedCredits: PdfCredits | undefined,
  signal: AbortSignal): Promise<ScreenplayLayout | undefined> {
  // Reuse only the exact completed source and credits that produced the visible
  // pages. A cancelled export stops waiting; it never cancels reader layout.
  const matches = () => props.entries === entries && props.complete && !props.preview &&
    JSON.stringify(props.credits) === JSON.stringify(expectedCredits);
  if (props.physicalPage || !matches() || failed.value) return undefined;
  if (!preparing.value && layout.value && laidOutEntries.value === entries) return layout.value;
  return new Promise((resolve, reject) => {
    const finish = (value?: ScreenplayLayout, error?: unknown) => {
      stop(); signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(undefined, signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const stop = watch([() => props.entries, () => props.complete, () => props.credits, preparing, layout, failed], () => {
      if (!matches() || failed.value) finish();
      else if (!preparing.value && layout.value && laidOutEntries.value === entries) finish(layout.value);
    }, { flush: 'post' });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
defineExpose({ turn, followTarget, gotoLine, gotoDialogue, firstBodyPage, rewindTarget, layoutForExport, bookContents, current, chosenStop, gotoStop });
const focusedEntry = ref<ScreenplayEntry>();
const inspectedEntry = ref<ScreenplayEntry>();
const inspectedWord = ref<TranscriptWord>();
const inspectedSources = computed(() => {
  if (!inspectedEntry.value || !layout.value) return [];
  const index = props.physicalPage ? props.physicalPage.entries.find(item => readerEntryKey(item.entry) === readerEntryKey(inspectedEntry.value!))?.index ?? -1 : laidOutEntries.value.findIndex(item => readerEntryKey(item) === readerEntryKey(inspectedEntry.value!));
  if (index < 0) return [];
  for (const page of layout.value.pages) for (const element of page.elements) {
    if (element.kind === 'text' && element.entryIndices?.includes(index))
      return element.entryIndices.map(i => entryAt(i)).filter((entry): entry is ScreenplayEntry => !!entry);
  }
  return [];
});
const inspectedScene = computed(() => {
  const entry = inspectedEntry.value;
  if (!entry) return undefined;
  const index = laidOutEntries.value.findIndex(item => readerEntryKey(item) === readerEntryKey(entry));
  return scenes.value[index];
});
const menu = ref<{ x: number; y: number; entry: ScreenplayEntry; word?: TranscriptWord }>();
const menuButton = ref<HTMLButtonElement>();
let priorFocus: HTMLElement | SVGElement | null = null;
let pressTimer: ReturnType<typeof setTimeout> | undefined;
let pressPoint: { x: number; y: number } | undefined;
let suppressClick = false;
function wordFor(entry: ScreenplayEntry, target: EventTarget | null) {
  if (entry.type !== 'voice' || !(target instanceof Element)) return undefined;
  const key = target.closest<HTMLElement>('[data-word-key]')?.dataset.wordKey;
  return entry.line.words.find(word => key === `${entry.line.clip_id}:${word.word_index}`);
}
function openMenu(entry: ScreenplayEntry, event: MouseEvent) {
  event.preventDefault();
  priorFocus = (document.activeElement instanceof HTMLElement || document.activeElement instanceof SVGElement) ? document.activeElement : null;
  focusedEntry.value = entry;
  menu.value = { x: Math.min(event.clientX, Math.max(8, innerWidth - 160)), y: Math.min(event.clientY, Math.max(8, innerHeight - 60)), entry, word: wordFor(entry, event.target) };
  void nextTick(() => menuButton.value?.focus());
}
function inspect(entry: ScreenplayEntry, word?: TranscriptWord) {
  if (!menu.value) priorFocus = (document.activeElement instanceof HTMLElement || document.activeElement instanceof SVGElement) ? document.activeElement : null;
  inspectedEntry.value = entry;
  inspectedWord.value = word;
  menu.value = undefined;
}
function closeMenu() {
  menu.value = undefined;
  void nextTick(() => priorFocus?.focus());
}
function closeInspector() {
  inspectedEntry.value = undefined;
  inspectedWord.value = undefined;
  void nextTick(() => priorFocus?.focus());
}
const focusedTimelineEntry = ref<string>();
function timelineFocus(entry: ScreenplayEntry | undefined) {
  focusedEntry.value = entry;
  if (entry) focusedTimelineEntry.value = readerEntryKey(entry);
}
function timelineKey(entry: ScreenplayEntry, event: KeyboardEvent) {
  contextKey(entry, event);
  // A clicked name keeps the focus: the arrows, Home and End go on from its entry. Enter and Space are the name's own.
  const named = event.target instanceof Element && event.target.hasAttribute('data-player-name');
  if (event.defaultPrevented || (event.target !== event.currentTarget && !named) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (props.playbackMode && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    const current = event.currentTarget as HTMLElement | SVGElement;
    const items = Array.from(current.closest('[data-screenplay-root]')?.querySelectorAll<HTMLElement | SVGElement>('[data-entry-start="true"]') ?? []);
    // The focus can be in another fragment of the entry than its stop: a clicked name or dialogue.
    const index = items.findIndex(item => item.dataset.entryKey === current.dataset.entryKey);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    event.preventDefault(); items[next]?.focus();
  } else if (named) {
    return;
  } else if (props.playbackMode && entry.type === 'voice' && event.key === ' ') {
    event.preventDefault(); emit('play', entry.line);
  } else if (props.playbackMode && followable(entry) && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault(); nameClicks!.follow(followable(entry)!);
  }
}
function contextKey(entry: ScreenplayEntry, event: KeyboardEvent) {
  if (event.key === 'Enter' && event.target === event.currentTarget && entry.type === 'voice' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    event.preventDefault();
    const click = new MouseEvent('click');
    if (props.playbackMode) emit('play', entry.line); else emit('addLine', entry.line, click);
    return;
  }
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
  event.preventDefault();
  const rect = (event.currentTarget as Element).getBoundingClientRect();
  const simulated = new MouseEvent('contextmenu', { clientX: rect.left + 12, clientY: rect.top + 12 });
  Object.defineProperty(simulated, 'target', { value: event.target });
  openMenu(entry, simulated);
}
function startPress(entry: ScreenplayEntry, event: PointerEvent) {
  suppressClick = false;
  if (event.pointerType !== 'touch') return;
  pressPoint = { x: event.clientX, y: event.clientY };
  const target = event.target;
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    suppressClick = true;
    const simulated = new MouseEvent('contextmenu', { clientX: event.clientX, clientY: event.clientY });
    Object.defineProperty(simulated, 'target', { value: target });
    openMenu(entry, simulated);
  }, 600);
}
function movePress(event: PointerEvent) {
  if (pressPoint && Math.hypot(event.clientX - pressPoint.x, event.clientY - pressPoint.y) > 10) clearTimeout(pressTimer);
}
function endPress() { clearTimeout(pressTimer); pressPoint = undefined; }
/** The click that ends a long press has already opened the Details menu. A name reads the prevented click as `held`. */
function dropHeldClick(event: MouseEvent) {
  if (suppressClick && event.detail > 0) { suppressClick = false; event.preventDefault(); }
}
function addDialogue(line: TranscriptLine, event: MouseEvent) {
  if (suppressClick) { suppressClick = false; event.preventDefault(); event.stopPropagation(); return; }
  if (event.detail === 0 || event.button !== 0 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || (props.selectionMode && !props.playbackMode)) return;
  if (!window.getSelection()?.isCollapsed) return;
  event.preventDefault(); event.stopPropagation();
  if (props.playbackMode) emit('play', line);
  else emit('addLine', line, event);
}
onBeforeUnmount(() => {
  clearTimeout(pressTimer); formatRequest.abort();
  if (browserFont) (document.fonts as FontFaceSet & { delete(font: FontFace): boolean }).delete(browserFont);
});
</script>
<template>
  <div ref="workspace" class="screenplay-workspace" :class="{ 'has-contents': contents.length && !compact }" :aria-busy="pageBusy">
  <aside v-if="contents.length && !compact" class="screenplay-contents-column" data-contents-scroller>
    <h2 class="contents-heading">Contents</h2>
    <ScreenplayContents :items="contents" :page="current" :time-zone="viewerZone" :at="demoStop" :chosen="chosenStop" @go="gotoStop" />
  </aside>
  <div class="screenplay-reader-column">
  <details v-if="contents.length && compact" class="screenplay-contents-compact" :open="compactOpen" @toggle="compactOpen = ($event.target as HTMLDetailsElement).open">
    <summary>Contents</summary>
    <div class="screenplay-contents-compact-list" data-contents-scroller>
      <ScreenplayContents :items="contents" :page="current" :time-zone="viewerZone" :at="demoStop" :chosen="chosenStop" @go="gotoStop" />
    </div>
  </details>
  <button type="button" class="screenplay-details-control" :disabled="!focusedEntry" @click="focusedEntry && inspect(focusedEntry)">Details for focused line</button>
  <p v-if="preparing && !layout" role="status">Formatting physical pages…</p>
  <p v-if="failed" role="alert">Couldn’t format these pages. <button type="button" @click="format">Retry formatting</button></p>
  <nav v-if="layout && !serverRendering && !preview" class="physical-navigation" aria-label="Physical screenplay pages">
    <button type="button" :disabled="current === 1" aria-label="First page" title="First page" @click="turn(1)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5v14m8-13-6 6 6 6m8-12-6 6 6 6" /></svg></button>
    <button type="button" :disabled="current === 1" aria-label="Previous page" title="Previous page" @click="turn(current - 1)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg></button>
    <label class="physical-page-jump"><span class="sr-only">Page</span><input type="number" min="1" :max="availablePageCount" :value="current" @change="turn(Number(($event.target as HTMLInputElement).value) || 1)"></label>
    <span class="physical-page-total" role="status"><span aria-hidden="true">/ </span><span class="sr-only">of </span>{{ physicalPage || (complete && !preparing) ? availablePageCount : '…' }}</span>
    <button type="button" :disabled="(complete || cancelled) && current === availablePageCount" aria-label="Next page" title="Next page" @click="nextPage()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg></button>
    <button type="button" :disabled="(complete || cancelled) && current === availablePageCount" aria-label="Last page" title="Last page" @click="lastPage()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 6 6 6-6 6m8-12 6 6-6 6m8-13v14" /></svg></button>
  </nav>
  <template v-if="layout && paper">
  <div class="physical-sheet" :class="{ 'fit-page': props.fitPage && !serverRendering }" v-for="visibleSheet in (serverRendering ? layout.pages : sheet ? [sheet] : [])" :key="visibleSheet.number">
  <svg :viewBox="`0 0 ${paper.width} ${paper.height}`" role="document" tabindex="0"
    :aria-label="preview ? 'Unnumbered screenplay preview' : `${featuredSteamId ? 'Actor sides' : 'Screenplay'} physical page ${current}; Page Up and Page Down turn pages`"
    @keydown="pageKey" class="physical-paper" data-screenplay-root :data-page-number="preview ? undefined : visibleSheet.number">
    <image v-for="slot in physicalPage?.page.castAvatars" :key="slot.steamId"
      :href="(apiBase || '') + '/api/speakers/' + slot.steamId + '/avatar'" :x="slot.x" :y="slot.y"
      :width="slot.size" :height="slot.size" aria-hidden="true" />
    <template v-for="(element, index) in visibleSheet.elements" :key="index">
      <image v-if="element.kind === 'image'" :href="element.data" :x="element.x" :y="element.y" :width="element.width" :height="element.height" />
      <PlayerNameLink v-else-if="element.kind === 'link'" svg :href="element.url" :name="castNameFor(element)"><rect :x="element.x" :y="element.y" :width="element.width" :height="element.height" fill="transparent" /></PlayerNameLink>
      <g v-else-if="!preview || element.part !== 'pageNumber'" :data-part="element.part" :data-entry-index="element.entryIndex"
        :data-entry-key="entryFor(element) ? readerEntryKey(entryFor(element)!) : undefined" :data-clip-id="lineFor(element)?.clip_id" :data-entry-start="element.entryIndex !== null && firstFragments.entries.get(element.entryIndex) === index ? 'true' : undefined"
        :tabindex="element.entryIndex !== null && firstFragments.entries.get(element.entryIndex) === index ? (!playbackMode || readerEntryKey(entryFor(element)!) === timelineEntryKey ? 0 : -1) : undefined" role="group"
        :aria-label="fragmentLabel(element)"
        :aria-current="!!highlightClipId && lineFor(element)?.clip_id === highlightClipId ? 'location' : undefined"
        :class="{ 'dialogue-hover': element.part === 'body' && !!hoveredClipId && lineFor(element)?.clip_id === hoveredClipId, 'reader-target': !!highlightClipId && lineFor(element)?.clip_id === highlightClipId, 'playing-line': !!playingClipId && lineFor(element)?.clip_id === playingClipId, 'player-highlight': entryFor(element) && featuresPlayer(entryFor(element)!, highlightSteamId), 'in-cart': lineFor(element) && cartLineKeys?.has(snapshot + ':' + lineFor(element)!.clip_id) }"
        @pointerenter="element.part === 'body' && (hoveredClipId = lineFor(element)?.clip_id)"
        @pointerleave="element.part === 'body' && (hoveredClipId = undefined)"
        @focusin="timelineFocus(entryFor(element))"
        @contextmenu="entryFor(element) && openMenu(entryFor(element)!, $event)"
        @keydown="entryFor(element) && timelineKey(entryFor(element)!, $event)"
        @pointerdown="entryFor(element) && startPress(entryFor(element)!, $event)" @pointermove="movePress" @pointerup="endPress" @pointercancel="endPress"
        @click.capture="element.part !== 'body' ? entryFor(element) && dropHeldClick($event) : lineFor(element) && addDialogue(lineFor(element)!, $event)">
        <title v-if="entryFor(element)">{{ fragmentLabel(element) }}</title>
        <rect v-bind="rect(element)" class="fragment-background" />
        <ScreenplayFragment :fragment="element" :profile-href="profileFor(element)" :playback-mode="playbackMode" :words-by-index="wordsFor(element)" :tab-word-index="element.entryIndex !== null && firstFragments.wordStops.get(element.entryIndex)?.fragment === index ? firstFragments.wordStops.get(element.entryIndex)?.wordIndex : undefined" :line="lineFor(element)" :selected="selected" :selection-mode="selectionMode" :api-base="apiBase"
          @focus-word="word => entryFor(element) && focusedWords.set(readerEntryKey(entryFor(element)!), word)"
          @play="(word, event) => emit('playWord', lineFor(element)!, word, event)"
          @choose="(word, extend) => emit('choose', lineFor(element)!, word, extend)" />
      </g>
    </template>
  </svg>
  <div v-if="!serverRendering" class="mobile-paper" data-screenplay-root tabindex="0" role="document" :data-page-number="preview ? undefined : visibleSheet.number" :aria-label="preview ? 'Unnumbered screenplay preview' : `${featuredSteamId ? 'Actor sides' : 'Screenplay'} page ${current}`" @keydown="pageKey">
    <template v-for="(element, index) in visibleSheet.elements" :key="index">
      <img v-if="element.kind === 'image'" :src="element.data" alt="" />
      <div v-else-if="element.kind === 'text' && (!preview || element.part !== 'pageNumber')" :class="['mobile-fragment', 'part-' + element.part, { 'player-highlight': entryFor(element) && featuresPlayer(entryFor(element)!, highlightSteamId), 'in-cart': lineFor(element) && cartLineKeys?.has(snapshot + ':' + lineFor(element)!.clip_id), 'reader-target': !!highlightClipId && lineFor(element)?.clip_id === highlightClipId, 'playing-line': !!playingClipId && lineFor(element)?.clip_id === playingClipId, 'dialogue-hover': element.part === 'body' && !!hoveredClipId && lineFor(element)?.clip_id === hoveredClipId }]"
        :data-part="element.part" :data-entry-index="element.entryIndex" :data-clip-id="lineFor(element)?.clip_id"
        :data-entry-key="entryFor(element) ? readerEntryKey(entryFor(element)!) : undefined" :data-entry-start="element.entryIndex !== null && firstFragments.entries.get(element.entryIndex) === index ? 'true' : undefined"
        :tabindex="element.entryIndex === null ? undefined : firstFragments.entries.get(element.entryIndex) === index && (!playbackMode || readerEntryKey(entryFor(element)!) === timelineEntryKey) ? 0 : -1"
        role="group" :aria-label="fragmentLabel(element)" @pointerenter="element.part === 'body' && (hoveredClipId = lineFor(element)?.clip_id)" @pointerleave="element.part === 'body' && (hoveredClipId = undefined)" :aria-current="!!highlightClipId && lineFor(element)?.clip_id === highlightClipId ? 'location' : undefined" @focusin="timelineFocus(entryFor(element))"
        @contextmenu="entryFor(element) && openMenu(entryFor(element)!, $event)" @keydown="entryFor(element) && timelineKey(entryFor(element)!, $event)"
        @pointerdown="entryFor(element) && startPress(entryFor(element)!, $event)" @pointermove="movePress" @pointerup="endPress" @pointercancel="endPress"
        @click.capture="element.part !== 'body' ? entryFor(element) && dropHeldClick($event) : lineFor(element) && addDialogue(lineFor(element)!, $event)">
        <img v-if="mobileAvatarFor(element)" class="mobile-avatar" :src="(apiBase || '') + '/api/speakers/' + mobileAvatarFor(element)!.steamId + '/avatar'" alt="" />
        <ScreenplayFragment html :fragment="element" :profile-href="mobileProfileFor(element)" :playback-mode="element.part === 'front' ? false : playbackMode" :words-by-index="wordsFor(element)" :tab-word-index="element.entryIndex !== null && firstFragments.wordStops.get(element.entryIndex)?.fragment === index ? firstFragments.wordStops.get(element.entryIndex)?.wordIndex : undefined" :line="lineFor(element)" :selected="selected" :selection-mode="selectionMode" :api-base="apiBase"
          @focus-word="word => entryFor(element) && focusedWords.set(readerEntryKey(entryFor(element)!), word)" @play="(word, event) => emit('playWord', lineFor(element)!, word, event)" @choose="(word, extend) => emit('choose', lineFor(element)!, word, extend)" />
      </div>
    </template>
  </div>
  </div>
  </template>
  <div v-if="menu" class="screenplay-context-menu" role="menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @keydown.esc.stop="closeMenu">
    <button ref="menuButton" type="button" role="menuitem" @click="inspect(menu!.entry, menu!.word)">Details</button>
  </div>
  <ScreenplayInspector v-if="inspectedEntry" :entry="inspectedEntry" :source-entries="inspectedSources" :scene="inspectedScene" :word="inspectedWord" :api-base="apiBase"
    :in-cart="inspectedEntry.type === 'voice' && !!cartLineKeys?.has(snapshot + ':' + inspectedEntry.line.clip_id)"
    @close="closeInspector" @play="emit('play', $event)" @play-word="(line, word, event) => emit('playWord', line, word, event)"
    @add-line="(line, event) => emit('addLine', line, event)" />
  </div>
  </div>
</template>
<style scoped>
.screenplay-workspace.has-contents { display: grid; grid-template-columns: minmax(12rem, 15rem) minmax(0, 1fr); column-gap: 1.5rem; align-items: start; }
.screenplay-reader-column { min-width: 0; }
.screenplay-contents-column { position: sticky; top: 1rem; max-height: calc(100svh - 2rem); overflow-y: auto; overscroll-behavior: contain;
  margin-top: 1rem; padding: .75rem .5rem .75rem .75rem; border: 1px solid var(--line); background: var(--surface-raised); }
.contents-heading { margin: 0 0 .5rem .5rem; font-family: var(--font-display); font-size: 1rem; font-weight: 400; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
.screenplay-contents-compact { margin: .5rem 0; border: 1px solid var(--line); background: var(--surface-raised); }
.screenplay-contents-compact > summary { min-height: 2.75rem; padding: .7rem .9rem; cursor: pointer; font-family: var(--font-display); letter-spacing: .06em; text-transform: uppercase; }
.screenplay-contents-compact-list { max-height: min(60svh, 28rem); overflow-y: auto; overscroll-behavior: contain; padding: 0 .5rem .6rem; }
@media print { .screenplay-workspace.has-contents { display: block; } .screenplay-contents-column, .screenplay-contents-compact { display: none; } }
.physical-sheet { width: min(100%, 816px); margin: 1rem auto; background: #fff; box-shadow: 0 8px 32px #0003; }
.physical-sheet.fit-page { width: min(100%, 816px, calc((100svh - 160px) * 612 / 792)); }
@media print { .physical-sheet.fit-page { width: 100%; } }
.physical-paper { display: block; width: 100%; height: auto; font-family: PhysicalScreenplay; font-weight: 400; font-style: normal; font-kerning: none; font-variant-ligatures: none; letter-spacing: 0; word-spacing: 0; fill: #000; white-space: pre; }
.mobile-paper { display: none; }
@media screen and (max-width: 650px) {
  .physical-paper { display: none; }
  .mobile-paper { display: block; padding: 1.25rem; color: #000; font: 16px/1.45 PhysicalScreenplay, monospace; overflow-wrap: anywhere; }
  .mobile-paper img { max-width: 100%; height: auto; }
  .mobile-paper .mobile-avatar { width: 2rem; height: 2rem; object-fit: cover; vertical-align: middle; margin-right: .5rem; }
  .mobile-fragment { white-space: pre-wrap; }
  .mobile-fragment.part-front, .mobile-fragment.part-speaker, .mobile-fragment.part-cue { text-align: center; }
  .mobile-fragment.part-heading, .mobile-fragment.part-scene { margin-top: .75rem; }
  .mobile-fragment.player-highlight { background: #ffe686; }
  .mobile-fragment.in-cart { background: #d5e8ce; }
  .mobile-fragment.playing-line, .mobile-fragment.reader-target { background: #ffe45c; }
  .mobile-fragment.dialogue-hover { background: #f3e5ba; }
}
.physical-paper g:focus-visible { outline: none; }
.physical-paper g:focus-visible text { text-decoration: underline; }
.fragment-background { fill: transparent; pointer-events: none; }
.player-highlight .fragment-background { fill: #ffe686; }
.in-cart .fragment-background { fill: #d5e8ce; }
.dialogue-hover .fragment-background { fill: #f3e5ba; }
.playing-line .fragment-background { fill: #ffe45c; }
.physical-navigation { display: flex; flex-wrap: nowrap; align-items: center; justify-content: center; gap: 4px; margin: .5rem auto; }
.physical-navigation > button { display: grid; place-items: center; flex: 0 0 40px; width: 40px; min-width: 40px; height: 40px; min-height: 40px; padding: 8px; }
.physical-navigation > button svg { display: block; width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.physical-page-jump { display: block; flex: 0 0 auto; margin: 0; }
.physical-navigation input { box-sizing: border-box; width: 3.5rem; min-height: 40px; margin: 0; padding: 4px; text-align: center; }
.physical-page-total { flex: 0 0 auto; min-width: 2rem; padding-right: 4px; white-space: nowrap; font-variant-numeric: tabular-nums; }
@media print { .physical-navigation { display: none; } }

.screenplay-details-control:not(:focus-visible) { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.screenplay-details-control:focus-visible { display: block; margin: 0 0 .75rem auto; }
.screenplay-context-menu { position: fixed; z-index: 110; padding: .3rem; background: #f4ead5; color: #24211b; box-shadow: 0 3px 12px #0005; }
.screenplay-context-menu button { min-width: 8rem; min-height: 2.75rem; text-align: left; }
@media print { .screenplay-details-control, .screenplay-context-menu { display: none; } }
</style>
