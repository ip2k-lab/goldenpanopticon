<script setup lang="ts">
import { traceArchiveAction } from "./telemetry-actions";
import { siteMuted, syncNativeMute } from './site-audio';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import MememelderVocabulary from './MememelderVocabulary.vue';
import MememelderCompletion from './MememelderCompletion.vue';
import {
  recordedWordEdit,
  type Completion,
  reconcilePicks, exactResponse, ExactSelectionError, type ExactPick,
} from './mememelder-vocabulary-state';
import { checkedResponse, generationResult, RemixRevision, retryWhenBusy } from './remix-state';
import PhraseSuggestions from './PhraseSuggestions.vue';
import SpeakerIdentity from './SpeakerIdentity.vue';
type Speaker = { steamid: string; name: string; clip_count: number };
type Check = {
  snapshot: string;
  steamid: string;
  text: string;
  tokens: {
    text: string;
    normalized: string;
    start: number;
    end: number;
    available: boolean;
  }[];
  missing: string[];
  can_generate: boolean;
};
const props = defineProps<{
  snapshot: string;
  speaker?: { steamid: string; name: string };
}>();
const speakerInput = ref<HTMLInputElement>();
const lookupRequested = ref(false);
let pickerObserver: IntersectionObserver | undefined;
onMounted(() => {
  if (!speakerInput.value) return;
  if (!window.IntersectionObserver) {
    lookupRequested.value = !chosen.value;
    return;
  }
  pickerObserver = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    if (!chosen.value) lookupRequested.value = true;
    pickerObserver?.disconnect();
  });
  pickerObserver.observe(speakerInput.value);
});
const phraseInput = ref<HTMLTextAreaElement>();
async function useWord(token: string, completion?: Completion, occurrenceId?: string) {
  const edit = recordedWordEdit(text.value, picks.value, token, completion, occurrenceId);
  if (!edit) {
    error.value =
      'This choice no longer fits. Keep the phrase within 100 words and 1,000 characters.';
    return;
  }
  text.value = edit.text;
  // Replace the conservative manual-edit result with this validated known edit.
  picks.value = edit.picks;
  await nextTick();
  phraseInput.value?.focus();
  phraseInput.value?.setSelectionRange(edit.text.length, edit.text.length);
}
const query = ref(''),
  speakers = ref<Speaker[]>([]),
  chosen = ref<Speaker>(),
  text = ref('');
const picks = ref<ExactPick[]>([]);
const pickerOpen = ref(true);
watch(text, (value, previous) => { picks.value = reconcilePicks(previous, value, picks.value); }, { flush: 'sync' });
watch([chosen, () => props.snapshot], () => { picks.value = []; }, { flush: 'sync' });
async function togglePicker() {
  pickerOpen.value = !pickerOpen.value;
  lookupRequested.value = pickerOpen.value;
  if (pickerOpen.value) {
    query.value = '';
    await nextTick();
    speakerInput.value?.focus();
  }
}
const lookupBusy = ref(false),
  lookupError = ref(''),
  checking = ref(false),
  generating = ref(false),
  busy = ref(''),
  error = ref('');
const check = ref<Check>(),
  preview = ref(''),
  previewText = ref(''),
  previewFilename = ref(''),
  selection = ref(''),
  rerolling = ref(false),
  rerollStatus = ref(''),
  retryCheck = ref(0),
  retryLookup = ref(0);
const edits = new RemixRevision(),
  lookups = new RemixRevision();
let checkTimer: ReturnType<typeof setTimeout>, lookupTimer: ReturnType<typeof setTimeout>;
const canGenerate = computed(
  () =>
    !!check.value?.can_generate && !!chosen.value && !checking.value && !generating.value,
);
const segments = computed(() => {
  const items: { text: string; available?: boolean }[] = [];
  let offset = 0;
  for (const token of check.value?.tokens ?? []) {
    if (token.start > offset) items.push({ text: text.value.slice(offset, token.start) });
    items.push({
      text: text.value.slice(token.start, token.end),
      available: token.available,
    });
    offset = token.end;
  }
  if (offset < text.value.length) items.push({ text: text.value.slice(offset) });
  return items;
});
function discardPreview() {
  if (preview.value) URL.revokeObjectURL(preview.value);
  preview.value = '';
  previewText.value = '';
  previewFilename.value = '';
  selection.value = '';
  rerollStatus.value = '';
}
function select(speaker: Speaker) {
  lookupRequested.value = false;
  pickerOpen.value = false;
  chosen.value = speaker;
  query.value = '';
  speakers.value = [];
  lookupError.value = '';
}
watch(
  () => props.speaker,
  (speaker) => {
    if (speaker) select({ ...speaker, clip_count: 0 });
  },
  { immediate: true },
);
watch(
  [query, () => props.snapshot, retryLookup, lookupRequested],
  () => {
    lookups.invalidate();
    clearTimeout(lookupTimer);
    speakers.value = [];
    lookupError.value = '';
    lookupBusy.value = lookupRequested.value;
    if (!lookupRequested.value) return;
    lookupTimer = setTimeout(async () => {
      const { revision, signal } = lookups.request();
      try {
        const p = new URLSearchParams({
          q: query.value,
          snapshot: props.snapshot,
          limit: '12',
        });
        const response = await checkedResponse(
          await fetch('/api/mememelder/speakers?' + p, { signal }),
        );
        const data = await response.json();
        if (lookups.current(revision)) speakers.value = data.speakers;
      } catch (e) {
        if (lookups.current(revision) && !signal.aborted)
          lookupError.value = "Couldn’t load speakers. Try again.";
      } finally {
        if (lookups.current(revision)) lookupBusy.value = false;
      }
    }, 250);
  },
  { immediate: true, flush: 'sync' },
);
watch(
  [text, chosen, () => props.snapshot, picks, retryCheck],
  (current, previous) => {
    edits.invalidate();
    clearTimeout(checkTimer);
    if (current.slice(0, 4).some((value, index) => value !== previous[index]))
      discardPreview();
    check.value = undefined;
    error.value = '';
    busy.value = '';
    generating.value = false;
    checking.value = !!chosen.value && !!text.value.trim();
    if (!checking.value) return;
    checkTimer = setTimeout(async () => {
      const { revision, signal } = edits.request();
      const body = {
        snapshot: props.snapshot,
        steamid: chosen.value!.steamid,
        text: text.value,
        picks: picks.value,
      };
      try {
        const response = await retryWhenBusy(
          async () =>
            exactResponse(
              await fetch('/api/mememelder/check', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal,
              }),
            ),
          signal,
          seconds => {
            if (edits.current(revision))
              busy.value = `The archive is busy. Checking again in ${seconds} s…`;
          },
        );
        const data: Check = await response.json();
        if (edits.current(revision)) {
          if (
            data.steamid !== body.steamid ||
            data.text !== body.text ||
            data.snapshot !== body.snapshot
          )
            throw new Error('Word check did not match this phrase. Try again.');
          check.value = data;
        }
      } catch (e) {
        if (edits.current(revision) && !signal.aborted)
          error.value = (e as Error).message;
      } finally {
        if (edits.current(revision)) {
          checking.value = false;
          busy.value = '';
        }
      }
    }, 300);
  },
  { flush: 'sync' },
);
function generate(reroll = false) {
  return traceArchiveAction('remix.generate', request => performGenerate(reroll, request));
}
async function performGenerate(reroll: boolean, requestFetch: typeof fetch) {
  if (!canGenerate.value || (reroll && (!preview.value || !selection.value))) return;
  const { revision, signal } = edits.request();
  generating.value = true;
  rerolling.value = reroll;
  error.value = '';
  busy.value = '';
  rerollStatus.value = '';
  const body = {
    snapshot: props.snapshot,
    steamid: chosen.value!.steamid,
    text: text.value,
    picks: picks.value,
    selection: true,
    ...(reroll ? { reroll: selection.value } : {}),
  };
  try {
    // One generate per tab: canGenerate excludes `generating`, and a busy reply
    // (429 while this IP's earlier request still runs, or 503) waits for Retry-After.
    const response = await retryWhenBusy(
      async () =>
        generationResult(
          await exactResponse(await requestFetch('/api/mememelder', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal,
          })),
        ),
      signal,
      seconds => {
        if (edits.current(revision))
          busy.value = `The archive is busy. Trying again in ${seconds} s…`;
      },
    );
    if (edits.current(revision) && !signal.aborted) {
      if (!response) {
        rerollStatus.value =
          'No different recorded takes are available. Your preview is unchanged.';
        return;
      }
      discardPreview();
      preview.value = URL.createObjectURL(response.blob);
      previewText.value = body.text;
      previewFilename.value = response.filename;
      selection.value = response.selection;
      rerollStatus.value = reroll
        ? 'New recorded takes selected. Play or download your rerolled preview.'
        : '';
    }
  } catch (e) {
    if (edits.current(revision) && !signal.aborted) {
      error.value = (e as Error).message;
      if (e instanceof ExactSelectionError) {
        discardPreview();
        check.value = undefined;
      }
    }
  } finally {
    if (edits.current(revision) && !signal.aborted) {
      generating.value = false;
      rerolling.value = false;
      busy.value = '';
    }
  }
}
onBeforeUnmount(() => {
  pickerObserver?.disconnect();
  clearTimeout(checkTimer);
  clearTimeout(lookupTimer);
  edits.invalidate();
  lookups.invalidate();
  discardPreview();
});
</script>
<template>
  <section id="mememelder" class="remix-panel" aria-labelledby="mememelder-title">
    <div class="remix-heading">
      <div class="melder-title">
        <img
          class="manmelter-icon"
          src="/items/manmelter.png"
          alt="TF2 Manmelter weapon"
          width="128"
          height="128"
        />
        <div>

          <h2 id="mememelder-title">Mememelder</h2>
        </div>
      </div>
      <div v-if="chosen" class="melder-speaker"><SpeakerIdentity :speaker-id="chosen.steamid" :name="chosen.name" :avatar-size="28" />
        <button type="button" class="speaker-refresh" aria-label="Choose another speaker" :aria-expanded="pickerOpen" aria-controls="melder-speaker-picker" @click="togglePicker">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/></svg>
        </button></div>
    </div>
    <div class="remix-columns">
      <div class="speaker-picker">
        <div v-show="pickerOpen" id="melder-speaker-picker">
        <label for="remix-speaker" class="sr-only">Find a speaker</label
        ><input
          id="remix-speaker"
          ref="speakerInput"
          @focus="lookupRequested = true"
          @input="lookupRequested = true"
          v-model="query"
          type="search"
          placeholder="Search a handle or SteamID"
          autocomplete="off"
          maxlength="100"
          aria-describedby="speaker-help"
        />
        <p id="speaker-help" class="sr-only">
          Browse recent speakers or search by name. Results are limited to 12.
        </p>
        <p v-if="lookupBusy" role="status" class="hint">Finding speakers…</p>
        <div v-if="lookupError" class="error"><p role="alert">{{ lookupError }}</p><button type="button" :disabled="lookupBusy" @click="retryLookup++">Try again</button></div>
        <ul
          v-else-if="speakers.length"
          class="speaker-results"
          aria-label="Matching speakers"
        >
          <li v-for="speaker in speakers" :key="speaker.steamid">
            <button
              type="button"
              :aria-pressed="chosen?.steamid === speaker.steamid"
              @click="select(speaker)"
            >
              <SpeakerIdentity
                :speaker-id="speaker.steamid"
                :name="speaker.name"
                :profile-link="false"
                :avatar-size="28"
              /><span
                >{{ speaker.steamid }} ·
                {{ speaker.clip_count.toLocaleString() }} clips</span
              ><span v-if="chosen?.steamid === speaker.steamid">Selected</span>
            </button>
          </li>
        </ul>
        <p v-else-if="lookupRequested && !lookupBusy && !lookupError" class="hint">
          No speakers found. Try another name or SteamID.
        </p>
        </div>
        <MememelderVocabulary
          v-if="chosen"
          :snapshot="snapshot"
          :steamid="chosen.steamid"
          @append="(token, occurrenceId) => useWord(token, undefined, occurrenceId)"
        />
      </div>
      <div class="phrase-editor">
        <label for="remix-text">Your phrase</label
        ><textarea
          id="remix-text"
          ref="phraseInput"
          v-model="text"
          rows="3"
          maxlength="1000"
          placeholder="What should they say?"
          :disabled="!chosen"
          aria-describedby="remix-status"
        ></textarea>
        <MememelderCompletion
          v-if="chosen"
          :snapshot="snapshot"
          :steamid="chosen.steamid"
          :text="text"
          @choose="(completion, token) => useWord(token, completion)"
        />
        <p id="remix-status" role="status" aria-live="polite" class="word-status">
          {{
            !chosen
              ? 'Select a speaker to begin.'
              : checking
                ? 'Checking recorded words…'
                : !text.trim()
                  ? ''
                  : check?.can_generate
                    ? 'Ready.'
                    : check?.missing.length
                      ? `${check.missing.length} missing ${check.missing.length === 1 ? 'word' : 'words'}. Change the phrase to continue.`
                      : error
                        ? 'Check the phrase again or edit it to retry.'
                        : 'Enter at least one word.'
          }}
        </p>
        <div
          v-if="check?.tokens.length"
          class="word-preview"
          aria-label="Word availability"
        >
          <span
            v-for="(part, index) in segments"
            :key="index"
            :class="{
              'word-missing': part.available === false,
              'word-available': part.available === true,
            }"
            >{{ part.text
            }}<span v-if="part.available === false" class="sr-only">
              (missing)</span
            ></span
          >
        </div>
        <p v-if="check?.missing.length" class="missing-summary">
          <strong>Missing:</strong> {{ check.missing.join(', ') }}
        </p>
        <p v-if="busy" role="status" aria-live="polite" class="hint">{{ busy }}</p>
        <div v-if="error" class="error">
          <p role="alert">{{ error }}</p>
          <button v-if="chosen && text.trim()" type="button" @click="retryCheck++">
            Check phrase again
          </button>
        </div>
        <button v-if="picks.length" type="button" class="clear-takes" @click="picks = []">Clear selected takes ({{ picks.length }})</button>
        <div class="remix-actions">
          <button type="button" :disabled="!canGenerate" @click="generate()">
            {{
              generating && !rerolling ? 'Assembling WAV…' : 'Generate preview'
            }}</button
          ><button
            v-if="preview"
            type="button"
            class="reroll-button"
            :disabled="!canGenerate || !selection"
            @click="generate(true)"

          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
            >
              <rect
                x="2"
                y="2"
                width="16"
                height="16"
                rx="3"
                stroke="currentColor"
                stroke-width="1.5"
              />
              <g fill="currentColor">
                <circle cx="6" cy="6" r="1.4" />
                <circle cx="14" cy="6" r="1.4" />
                <circle cx="10" cy="10" r="1.4" />
                <circle cx="6" cy="14" r="1.4" />
                <circle cx="14" cy="14" r="1.4" />
              </g>
            </svg>
            {{ rerolling ? 'Rerolling…' : 'Reroll' }}</button
          ><a
            v-if="preview"
            class="download-wav"
            :href="preview"
            :download="previewFilename"
            >Download WAV</a
          ><button v-else type="button" disabled>Download WAV</button>
        </div>
        <p v-if="rerollStatus" role="status" aria-live="polite" class="hint">
          {{ rerollStatus }}
        </p>
        <figure v-if="preview" class="remix-output">
          <figcaption>
            Edited Remix · {{ chosen?.name }}<span>“{{ previewText }}”</span>
          </figcaption>
          <audio
            controls
            controlsList="nodownload"
            preload="metadata"
            :src="preview"
            :muted="siteMuted"
            @volumechange="syncNativeMute"
            aria-label="Generated remix preview"
          ></audio>
        </figure>
        <PhraseSuggestions
          v-if="chosen"
          :snapshot="snapshot"
          :steamid="chosen.steamid"
          :text="text"
          @use-phrase="text = $event"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.reroll-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
.reroll-button svg {
  flex: 0 0 18px;
}
</style>
