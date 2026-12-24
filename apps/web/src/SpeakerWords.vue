<script setup lang="ts">
import LocalTime from "./LocalTime.vue";
import TablePager from "./TablePager.vue";
import { onBeforeUnmount, ref, useId, watch } from "vue";
import WordFrequency from "./WordFrequency.vue";
import TranscriptWords from "./TranscriptWords.vue";
import LinePlayer from "./LinePlayer.vue";
import CartToggle from "./CartToggle.vue";
import { exactSeconds, transcriptHref } from "./transcript-state";
import type { TranscriptLine, TranscriptWord } from "./transcript-state";
const props = withDefaults(
  defineProps<{ speakerId: string; apiBase?: string }>(),
  { apiBase: "" },
);
type Occurrence = {
  occurrence_id: string;
  token_index: number;
  word_index: number | null;
  token: string;
  text: string;
  start: number;
  end: number;
  line: TranscriptLine;
  playable: boolean;
  start_seconds: number | null;
  timing_basis: "native_samples" | "asr_estimate" | "unavailable";
};
type OccurrencePage = {
  snapshot: string;
  token: string;
  next: string | null;
  previous: string | null;
  occurrences: Occurrence[];
};
const heading = useId(),
  words = ref<{ token: string; count: number }[]>([]),
  token = ref(""),
  chosen = ref(""),
  page = ref<OccurrencePage>(),
  error = ref<"cloud" | "instances" | "expired" | "">(""),
  busy = ref(false),
  cloudBusy = ref(false);
// A missing cursor is a valid retry of the first occurrence page.
let retryCursor: string | undefined;
const player = ref<InstanceType<typeof LinePlayer>>();
let cloudRequest: AbortController | undefined,
  occurrenceRequest: AbortController | undefined;
async function loadCloud() {
  cloudRequest?.abort();
  occurrenceRequest?.abort();
  cloudRequest = new AbortController();
  const request = cloudRequest;
  cloudBusy.value = true;
  busy.value = false;
  token.value = "";
  player.value?.clear();
  words.value = [];
  page.value = undefined;
  chosen.value = "";
  error.value = "";
  try {
    const response = await fetch(
      `${props.apiBase}/api/speakers/${props.speakerId}/words`,
      { signal: request.signal },
    );
    if (!response.ok)
      throw new Error("Spoken words are temporarily unavailable.");
    const data = await response.json();
    if (!request.signal.aborted) {
      words.value = data.words;
      token.value = data.token;
    }
  } catch {
    if (!request.signal.aborted) error.value = "cloud";
  } finally {
    if (!request.signal.aborted) cloudBusy.value = false;
  }
}
async function occurrences(word: string, cursor?: string) {
  occurrenceRequest?.abort();
  occurrenceRequest = new AbortController();
  const request = occurrenceRequest;
  busy.value = true;
  error.value = "";
  if (chosen.value !== word) page.value = undefined;
  chosen.value = word;
  player.value?.clear();
  try {
    const params = new URLSearchParams({
      word,
      token: page.value && cursor ? page.value.token : token.value,
      limit: "100",
    });
    if (cursor) params.set("cursor", cursor);
    const response = await fetch(
      `${props.apiBase}/api/speakers/${props.speakerId}/occurrences?${params}`,
      { signal: request.signal },
    );
    if (request.signal.aborted) return;
    if ([403, 404, 409, 410].includes(response.status)) {
      token.value = "";
      page.value = undefined;
      words.value = [];
      chosen.value = "";
      error.value = "expired";
      return;
    }
    if (!response.ok) throw new Error("Occurrence request failed");
    const data = await response.json();
    if (!request.signal.aborted) page.value = data;
  } catch {
    if (!request.signal.aborted) {
      retryCursor = cursor;
      error.value = "instances";
    }
  } finally {
    if (!request.signal.aborted) busy.value = false;
  }
}
function seek(line: TranscriptLine, word: TranscriptWord, event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const seconds = exactSeconds(word);
  if (seconds !== null)
    player.value?.play(
      props.apiBase + line.audio_url,
      line.speaker_name,
      seconds,
    );
}
function playOccurrence(item: Occurrence) {
  const word = item.line.words.find(
    (word) => word.word_index === item.word_index,
  );
  const seconds = word ? exactSeconds(word) : null;
  player.value?.play(
    props.apiBase + item.line.audio_url,
    item.line.speaker_name,
    item.timing_basis === "native_samples" ? (seconds ?? 0) : 0,
  );
}
function onPlay(event: Event) {
  document.querySelectorAll("audio").forEach((audio) => {
    if (audio !== event.target) audio.pause();
  });
}
watch(() => props.speakerId, loadCloud, { immediate: true });
onBeforeUnmount(() => {
  cloudRequest?.abort();
  occurrenceRequest?.abort();
});
</script>
<template>
  <section class="speaker-words" :aria-labelledby="heading">
    <h2 :id="heading">Most-spoken words</h2>
    <p class="hint">
      Choose a word to see every spoken instance by this speaker. Repeated words
      in one line appear separately.
    </p>
    <div v-if="error === 'cloud' || error === 'expired'">
      <p role="alert">{{ error === 'expired' ? "These results are out of date." : "Couldn’t load spoken words." }}</p>
      <button type="button" @click="loadCloud">{{ error === 'expired' ? "Refresh words" : "Try again" }}</button>
    </div>
    <WordFrequency :words="words" label="Speaker word frequencies" action="Show spoken instances" :selected="chosen" @select="occurrences" />
    <p v-if="cloudBusy" role="status">Loading spoken words…</p>
    <p v-if="!cloudBusy && !words.length && !error" class="hint">
      No spoken words available.
    </p>
    <p v-if="busy" role="status">Loading spoken instances…</p>
    <div v-if="error === 'instances'">
      <p role="alert">Couldn’t load instances of “{{ chosen }}”.</p>
      <button type="button" @click="occurrences(chosen, retryCursor)">Try again</button>
    </div>
    <div v-if="page" class="speaker-occurrences">
      <h3>Spoken instances of “{{ chosen }}”</h3>
      <p v-if="!page.occurrences.length" role="status">{{
        page.next ? "No matches in this group of recordings. Continue to search the next group." : "No more matches."
      }}</p>
      <ol v-else>
        <li v-for="item in page.occurrences" :key="item.occurrence_id">
          <p class="hint">
            <a
              :href="
                transcriptHref({
                  demoId: item.line.demo_id,
                  steamId: speakerId,
                })
              "
              ><LocalTime :value="item.line.recorded_at" /></a
            >
            · original token {{ item.token_index + 1 }} ·
            {{
              item.timing_basis === "native_samples"
                ? "Native sample timing"
                : item.timing_basis === "asr_estimate"
                  ? "ASR estimate; play full clip"
                  : "Word timing unavailable; play full clip"
            }}
          </p>
          <p>
            <TranscriptWords
              v-if="item.word_index !== null"
              :line="item.line"
              :api-base="apiBase"
              :highlighted-index="item.word_index ?? undefined"
              :selectable="false"
              @play="(word, event) => seek(item.line, word, event)"
            /><template v-else
              >{{ item.line.transcript.slice(0, item.start)
              }}<mark class="is-occurrence">{{
                item.line.transcript.slice(item.start, item.end)
              }}</mark
              >{{ item.line.transcript.slice(item.end) }}</template
            >
          </p>
          <button type="button" @click="playOccurrence(item)">
            {{
              item.timing_basis === "native_samples"
                ? "Play instance"
                : "Play full clip"
            }}</button
          ><a
            :href="
              apiBase +
              item.line.audio_url +
              (item.line.audio_url.includes('?') ? '&' : '?') +
              'download=true'
            "
            download
            >Original WAV</a
          ><CartToggle
            :clip="{
              clip_id: item.line.clip_id,
              snapshot: page.snapshot,
              speaker_name: item.line.speaker_name,
              steam_id: item.line.steam_id,
              transcript: item.line.transcript,
            }"
            :disabled="!item.line.audio_url"
          />
        </li>
      </ol>
      <TablePager label="Word occurrence pages" :count="page.occurrences.length"
        :total="words.find(item => item.token === chosen)?.count" :busy="busy"
        :previous="!!page.previous" :next="!!page.next"
        :next-label="page.occurrences.length ? 'Next instances' : 'Continue search'"
        @previous="page.previous && occurrences(chosen, page.previous)"
        @next="page.next && occurrences(chosen, page.next)" />
    </div>
    <LinePlayer ref="player" @play="onPlay" />
  </section>
</template>
<style scoped>
.speaker-occurrences ol {
  padding-left: 24px;
}
.speaker-occurrences li {
  padding: 12px 0 24px;
  border-bottom: 1px solid var(--line, #b4a384);
  line-height: 1.8;
}
.speaker-occurrences li > a {
  margin-left: 20px;
}
.speaker-words nav {
  display: flex;
  gap: 20px;
  margin: 20px 0;
}
</style>

<style scoped>
.speaker-occurrences .cart-toggle {
  margin-left: 16px;
}
</style>
