<script setup lang="ts">
import { requirePublicOrigin } from "./public-origin";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { toast } from "vue-sonner";
import { transcriptFilename } from "./export-filename";
import { traceArchiveAction } from "./telemetry-actions";
import type { ScreenplayEntry } from "./screenplay-state";
import type { PdfCredits, ScreenplayLayout } from "./screenplay-pdf";
type ReusableDocument = { entries: ScreenplayEntry[]; scope: unknown; token: string; snapshot: string; expires: string };
const props = defineProps<{
  format: "pdf" | "csv"; token: string; snapshot: string; showEvents: boolean; apiBase: string;
  preparedPdfUrl?: string;
  document?: ReusableDocument;
  documentPending?: Promise<ReusableDocument>;
  readerLayout?: (entries: ScreenplayEntry[], credits: PdfCredits | undefined, signal: AbortSignal) => Promise<ScreenplayLayout | undefined>;
  title: string; actorSides?: boolean; featuredSteamId?: string; disabled?: boolean;
}>();
const emit = defineEmits<{ busy: [value: boolean] }>();
const busy = ref(false), status = ref(""), failed = ref(false);
const badge = computed(() => props.format.toUpperCase());
const subject = computed(() => props.format === "csv" ? "transcript table" : props.actorSides ? "session actor sides" : "screenplay");
let request: AbortController | undefined;
function cancel() {
  const wasBusy = !!request;
  request?.abort();
  request = undefined;
  busy.value = false;
  if (wasBusy) emit("busy", false);
}
watch(() => [props.format, props.token, props.snapshot, props.showEvents, props.title, props.disabled, props.apiBase, props.actorSides, props.featuredSteamId], () => { cancel(); status.value = ""; failed.value = false; });
onBeforeUnmount(cancel);
function download() {
  return traceArchiveAction(props.format === "pdf" ? "screenplay.pdf" : "screenplay.csv", performDownload);
}
async function performDownload(requestFetch: typeof fetch) {
  if (busy.value || props.disabled) return;
  if (props.format === 'pdf' && props.preparedPdfUrl) {
    // The protected endpoint checks current policy and streams the precomputed
    // PDF directly to the browser; never collect the actor's book in JS.
    const link = document.createElement('a');
    link.href = props.preparedPdfUrl;
    link.download = '';
    document.body.append(link); link.click(); link.remove();
    return;
  }
  const controller = new AbortController();
  request = controller;
  const { signal } = controller;
  const source = { token: props.token, snapshot: props.snapshot, showEvents: props.showEvents };
  const options = { publicOrigin: requirePublicOrigin(import.meta.env.VITE_PUBLIC_ORIGIN), title: props.title, actorSides: props.actorSides, featuredSteamId: props.featuredSteamId, showEvents: props.showEvents };
  const apiBase = props.apiBase;
  busy.value = true;
  emit("busy", true);
  failed.value = false;
  const format = props.format;
  const label = badge.value;
  status.value = `Preparing ${label}…`;
  try {
    const { collectScreenplay, validateScreenplay, isSingleDemoScreenplay, fetchCastAvatars } = await import("./screenplay-export");
    let demoId: string | undefined;
    // Preparation can overlap the signed cursor traversal; all page and final
    // policy checks still run independently before any download is released.
    const preparedPdf = format === "pdf" ? Promise.all([
      import("./screenplay-pdf"), import("./assets/fonts/NotoSansMono-Regular.ttf?url"),
    ]).then(async ([pdf, { default: fontUrl }]) => {
      const response = await requestFetch(fontUrl, { signal });
      if (!response.ok) throw new Error("font");
      return { pdf, font: new Uint8Array(await response.arrayBuffer()) };
    }).then(value => ({ value }), error => ({ error })) : undefined;
    let preparedCredits: Promise<{ value: { data: Awaited<ReturnType<typeof import("./screenplay-credits").fetchScreenplayCredits>>; credits: PdfCredits } } | { error: unknown }> | undefined;
    const prepareScope = (page: { scope: unknown }) => {
      if (!isSingleDemoScreenplay(page.scope)) return;
      demoId = (page.scope as { demoId: string }).demoId;
      if (format !== "pdf" || options.actorSides) return;
      const expectedDemo = demoId;
      preparedCredits = import("./screenplay-credits").then(async common => {
        const data = await common.fetchScreenplayCredits(source.token, source.snapshot, apiBase, signal, requestFetch);
        if (data.demo_id !== expectedDemo) throw new Error("scope");
        const avatars = await fetchCastAvatars(common.castAvatarIds(data.cast), apiBase, signal, source);
        return { data, credits: { ...data, title: common.screenplayTitle(data), avatars } };
      }).then(value => ({ value }), error => ({ error }));
    };
    let readyDocument = props.document;
    if (!readyDocument && props.documentPending) {
      readyDocument = await new Promise<ReusableDocument>((resolve, reject) => {
        const aborted = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', aborted, { once: true });
        if (signal.aborted) aborted();
        props.documentPending!.then(value => { signal.removeEventListener('abort', aborted); resolve(value); }, error => { signal.removeEventListener('abort', aborted); reject(error); });
      });
      signal.throwIfAborted();
    }
    let entries: ScreenplayEntry[];
    if (readyDocument && readyDocument.token === source.token && readyDocument.snapshot === source.snapshot &&
        Number.isFinite(Date.parse(readyDocument.expires)) && Date.parse(readyDocument.expires) > Date.now()) {
      entries = readyDocument.entries;
      prepareScope(readyDocument);
    } else {
      entries = await collectScreenplay(source, apiBase, signal, pages => {
        status.value = `Preparing ${label}… ${pages} transcript pages read`;
      }, requestFetch, prepareScope);
    }
    let blob: Blob;
    let filenameSession: { map: string | null; recorded_at: string | null } | undefined;
    if (format === "csv") {
      const { createTranscriptCsv } = await import("./transcript-csv");
      signal.throwIfAborted();
      blob = createTranscriptCsv(entries);
    } else {
      const prepared = await preparedPdf!;
      if ("error" in prepared) throw prepared.error;
      const { pdf: { createScreenplayPdf, screenplayLayoutPdf }, font } = prepared.value;
      let credits;
      if (preparedCredits) {
        const prepared = await preparedCredits;
        if ("error" in prepared) throw prepared.error;
        filenameSession = prepared.value.data;
        credits = prepared.value.credits;
      }
      status.value = "Formatting PDF…";
      const layout = await props.readerLayout?.(entries, credits, signal);
      signal.throwIfAborted();
      blob = layout ? await screenplayLayoutPdf(layout, font, options.actorSides, signal) :
        await createScreenplayPdf(entries, font, { ...options, credits, fullDemoTimeline: !!demoId && !options.actorSides }, signal);
    }
    // Recheck current policy after formatting, before releasing any download.
    await validateScreenplay(source, apiBase, signal, requestFetch);
    signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = transcriptFilename(entries, format, filenameSession);
    document.body.append(link);
    link.click();
    link.remove();
    // Allow browsers time to start consuming the Blob before releasing it.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    // Keep the pager immediately usable after success; the existing live toast
    // announces completion without leaving a panel over the document controls.
    status.value = "";
    toast.success(`${label} download started.`);
  } catch {
    if (!signal.aborted) { failed.value = true; status.value = `Couldn’t download this ${format === "pdf" ? "screenplay" : "table"}. Try again using the download button.`; }
  } finally {
    controller.abort();
    if (request === controller) { request = undefined; busy.value = false; emit("busy", false); }
  }
}
</script>
<template>
  <div class="pdf-download">
    <button type="button" class="pdf-button" :disabled="disabled && !busy" :aria-label="busy ? `Cancel ${badge} download` : `${failed ? 'Retry download of' : 'Download entire'} ${subject} ${badge}`"
      :title="busy ? `Cancel ${badge} download` : status || `Download entire ${subject} as ${badge}`" :aria-busy="busy" @click="busy ? (cancel(), status = `${badge} download cancelled.`) : download()">
      <svg v-if="!busy" aria-hidden="true" viewBox="0 0 34 34" width="30" height="30" fill="none">
        <path d="M12 3h12l7 7v21H12V3Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M24 3v8h7M17 25h9" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <rect class="pdf-badge" x="1" y="14" width="25" height="11" rx="1" />
        <text x="4" y="22" fill="currentColor" font-size="8" font-family="Arial, sans-serif" font-weight="700">{{ badge }}</text>
      </svg>
      <svg v-else aria-hidden="true" viewBox="0 0 24 24" width="24" height="24"><path d="m6 6 12 12M18 6 6 18" stroke="currentColor" stroke-width="2" /></svg>
    </button>
    <div v-show="status" class="pdf-status-panel"><span class="pdf-status" role="status">{{ status }}</span><button v-if="!busy" type="button" aria-label="Dismiss download status" @click="status = ''">×</button></div>
  </div>
</template>
<style scoped>
.pdf-download { position: relative; display: inline-flex; flex: none; align-items: center; }
.pdf-status-panel { position: absolute; z-index: 4; top: 100%; right: 0; display: flex; align-items: start; gap: .5rem; width: min(20rem, 75vw); padding: .5rem; border: 1px solid var(--line); background: var(--surface-raised); box-shadow: 0 3px 8px #0002; overflow-wrap: anywhere; }
.pdf-status-panel button { flex: none; min-width: 28px; min-height: 28px; padding: 0; }
.pdf-button { display: inline-grid; place-items: center; padding: .25rem; min-width: 44px; min-height: 44px; color: var(--ink, #24211b); background: transparent; border: 1px solid transparent; }
.pdf-button:hover { color: #9e3428; }
.pdf-button:focus-visible { outline: 2px solid #9e3428; outline-offset: 2px; }
.pdf-badge { fill: #f4ead5; stroke: #9e3428; stroke-width: 1.4; }
.pdf-button svg text { fill: #9e3428; }
.pdf-status { font-size: .85rem; }
@media (max-width: 600px) {
  .pdf-button { width: 28px; min-width: 28px; min-height: 44px; padding: 0; }
  .pdf-button svg { width: 26px; height: 26px; }
}
@media print { .pdf-download { display: none; } }
</style>
