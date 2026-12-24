<script setup lang="ts">
import LocalTime from "./LocalTime.vue";
import { computed } from "vue";
import type { ScreenplayEntry } from "./screenplay-state";
import { chatMarker, eventAction, featuresPlayer } from "./screenplay-state";
import SpeakerIdentity from "./SpeakerIdentity.vue";
import PlayerNameLink from "./PlayerNameLink.vue";
import { timeLabel, transcriptHref, playsRecordingRow } from "./transcript-state";
import type { TranscriptLine } from "./transcript-state";
const props = withDefaults(
  defineProps<{ highlightClipId?: string; highlightSteamId?: string; lines: TranscriptLine[]; entries?: ScreenplayEntry[]; apiBase?: string; label?: string }>(),
  { apiBase: "", label: "Spoken lines" },
);
const rows = computed(() => props.entries ?? props.lines.map(line => ({ type: "voice" as const, line })));
const emit = defineEmits<{ play: [line: TranscriptLine] }>();
function playRow(line: TranscriptLine, event: MouseEvent) {
  if (line.audio_url && playsRecordingRow(event)) emit('play', line);
}
</script>
<template>
  <div
    class="voice-table-scroll"
    tabindex="0"
    :aria-label="label + '; scroll horizontally for all columns'"
    role="region"
  >
    <table class="voice-line-table" :aria-label="label">
      <thead>
        <tr>
          <th scope="col">Recorded (local)</th>
          <th scope="col">Demo time</th>
          <th scope="col">Round time</th>
          <th scope="col">Map</th>
          <th scope="col">Handle</th>
          <th scope="col">Steam ID</th>
          <th scope="col">Line</th>
          <th scope="col">Audio</th>
          <th scope="col">Time source</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="(entry, index) in rows" :key="index">
        <tr v-if="entry.type === 'event' && eventAction(entry.event)" :class="{'player-highlight': featuresPlayer(entry, highlightSteamId)}">
          <td><LocalTime :value="entry.event.recorded_at" /></td>
          <td>{{ timeLabel(entry.event.demo_time_ms) }}</td>
          <td>{{ timeLabel(entry.event.round_time_ms ?? null) }}</td>
          <td>{{ entry.event.map || "Unknown" }}</td>
          <td colspan="3" class="voice-dialogue">{{ eventAction(entry.event) }}</td>
          <td aria-label="Recorded game event; no audio">—</td>
          <td>—</td>
        </tr>
        <tr v-if="entry.type === 'chat'" class="chat-table-row" :class="{'player-highlight': featuresPlayer(entry, highlightSteamId)}">
          <td><LocalTime :value="entry.chat.recorded_at" /></td>
          <td>{{ timeLabel(entry.chat.demo_time_ms) }}</td>
          <td>{{ timeLabel(entry.chat.round_time_ms) }}</td>
          <td>{{ entry.chat.map || "Unknown" }}</td>
          <td><PlayerNameLink v-if="entry.chat.steam_id" :name="entry.chat.handle" :href="'#speaker/' + entry.chat.steam_id">{{ entry.chat.handle }}</PlayerNameLink><span v-else>{{ entry.chat.handle }}</span></td>
          <td class="voice-steamid">{{ entry.chat.steam_id || "Unresolved" }}</td>
          <td class="voice-dialogue"><small class="chat-marker">{{ chatMarker(entry.chat) }}<template v-if="entry.chat.is_dead"> · dead</template></small>{{ entry.chat.text }}</td>
          <td aria-label="Typed chat; no audio">—</td>
          <td>—</td>
        </tr>
        <template v-if="entry.type === 'voice'">
        <tr v-for="line in [entry.line]" :key="line.clip_id" tabindex="-1" @click="playRow(line, $event)"
          :data-clip-id="line.clip_id" :class="{'reader-target': line.clip_id === highlightClipId, 'player-highlight': featuresPlayer(entry, highlightSteamId)}"
          :aria-current="line.clip_id === highlightClipId ? 'location' : undefined">
          <td class="voice-utc">
            <a
              :href="transcriptHref({ demoId: line.demo_id, clipId: line.clip_id, view: 'screenplay' })"
              title="Open this demo screenplay"
              ><LocalTime :value="line.recorded_at" /></a
            >
          </td>
          <td>{{ timeLabel(line.demo_time_ms) }}</td>
          <td>{{ timeLabel(line.round_time_ms) }}</td>
          <td>{{ line.map || "Unknown" }}</td>
          <td>
            <SpeakerIdentity
              :speaker-id="line.steam_id"
              :name="line.speaker_name"
              :line="line"
              :api-base="apiBase"
              :avatar-size="24"
            />
          </td>
          <td class="voice-steamid">{{ line.steam_id || "Unresolved" }}</td>
          <td class="voice-dialogue">
            <slot name="words" :line="line" :index="index">{{
              line.transcript
            }}</slot>
          </td>
          <td>
            <div class="voice-audio">
              <button
                type="button"
                :aria-label="'Play clip by ' + line.speaker_name"
                @click="emit('play', line)"
              >
                Play</button
              ><a
                :href="
                  apiBase +
                  line.audio_url +
                  (line.audio_url.includes('?') ? '&' : '?') +
                  'download=true'
                "
                download
                :aria-label="'Download WAV by ' + line.speaker_name"
                >WAV</a
              ><slot name="actions" :line="line" />
            </div>
          </td>
          <td>{{ ["demo_listing", "source.session_at_listing"].includes(line.recorded_at_basis ?? "") ? "Demo listing" : "Time basis unrecorded" }}</td>
        </tr>
        </template>
        </template>
      </tbody>
    </table>
  </div>
</template>
