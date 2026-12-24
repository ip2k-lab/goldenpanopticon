<script setup lang="ts">
import LocalTime from './LocalTime.vue';
import SpeakerIdentity from './SpeakerIdentity.vue';
import type { ScreenplayEntry } from './screenplay-state';
import { chatMarker, eventAction, featuresPlayer } from './screenplay-state';
import { estimatedSpeechUtc, timeLabel, playsRecordingRow } from './transcript-state';
import type { TranscriptLine } from './transcript-state';
withDefaults(defineProps<{ entries: ScreenplayEntry[]; apiBase?: string; highlightClipId?: string; highlightSteamId?: string }>(), { apiBase: '' });
const emit = defineEmits<{ play: [line: TranscriptLine] }>();
</script>
<template>
  <div class="voice-table-scroll" tabindex="0" role="region" aria-label="Demo table; scroll horizontally for all columns">
    <table class="voice-line-table compact-demo-table" aria-label="Demo transcript">
      <thead><tr><th scope="col">Time</th><th scope="col">Round Time</th><th scope="col">Player</th><th scope="col">Line</th><th scope="col">Audio</th></tr></thead>
      <tbody>
        <template v-for="(entry, index) in entries" :key="index">
          <tr v-if="entry.type === 'voice'" tabindex="-1" @click="entry.line.audio_url && playsRecordingRow($event) && emit('play', entry.line)" :data-clip-id="entry.line.clip_id" :aria-current="entry.line.clip_id === highlightClipId ? 'location' : undefined" :class="{'reader-target': entry.line.clip_id === highlightClipId, 'player-highlight': featuresPlayer(entry, highlightSteamId)}">
            <td><LocalTime :value="estimatedSpeechUtc(entry.line.recorded_at ?? null, 'demo_listing', entry.line.demo_time_ms)" /></td><td>{{ timeLabel(entry.line.round_time_ms) }}</td>
            <td><SpeakerIdentity :speaker-id="entry.line.steam_id" :name="entry.line.speaker_name" :line="entry.line" :api-base="apiBase" :avatar-size="24" /></td>
            <td class="voice-dialogue"><slot name="words" :line="entry.line" :index="index">{{ entry.line.transcript }}</slot></td>
            <td><div class="voice-audio"><button type="button" :aria-label="'Play clip by ' + entry.line.speaker_name" @click="emit('play', entry.line)">Play</button><a :href="apiBase + entry.line.audio_url + (entry.line.audio_url.includes('?') ? '&' : '?') + 'download=true'" download :aria-label="'Download WAV by ' + entry.line.speaker_name">WAV</a><slot name="actions" :line="entry.line" /></div></td>
          </tr>
          <tr v-else-if="entry.type === 'chat'" class="chat-table-row" :class="{'player-highlight': featuresPlayer(entry, highlightSteamId)}">
            <td><LocalTime :value="estimatedSpeechUtc(entry.chat.recorded_at ?? null, 'demo_listing', entry.chat.demo_time_ms)" /></td><td>{{ timeLabel(entry.chat.round_time_ms) }}</td><td><SpeakerIdentity :speaker-id="entry.chat.steam_id" :name="entry.chat.handle" :api-base="apiBase" :avatar-size="24" /></td>
            <td class="voice-dialogue"><small class="chat-marker">{{ chatMarker(entry.chat) }}<template v-if="entry.chat.is_dead"> · dead</template></small>{{ entry.chat.text }}</td><td aria-label="Typed chat; no audio">—</td>
          </tr>
          <tr v-else-if="entry.type === 'event' && eventAction(entry.event)" :class="{'player-highlight': featuresPlayer(entry, highlightSteamId)}">
            <td><LocalTime :value="estimatedSpeechUtc(entry.event.recorded_at ?? null, 'demo_listing', entry.event.demo_time_ms)" /></td><td>{{ timeLabel(entry.event.round_time_ms) }}</td><td><SpeakerIdentity v-if="entry.event.actor_handle || entry.event.actor_steam_id" :speaker-id="entry.event.actor_steam_id ?? null" :name="entry.event.actor_handle || 'Unknown'" :api-base="apiBase" :avatar-size="24" /><SpeakerIdentity v-else-if="entry.event.participants?.length" :speaker-id="entry.event.participants[0].steam_id" :name="entry.event.participants[0].handle || 'Unknown'" :api-base="apiBase" :avatar-size="24" /><span v-else>—</span></td>
            <td class="voice-dialogue">{{ eventAction(entry.event) }}</td><td aria-label="Recorded game event; no audio">—</td>
          </tr>
        </template>
      </tbody>
    </table>
  </div>
</template>
