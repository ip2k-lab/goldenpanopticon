import Papa from "papaparse";
import { localTimestamp, utcInstant } from "./local-time.ts";
import { chatMarker, eventAction, type ScreenplayEntry } from "./screenplay-state.ts";

export function createTranscriptCsv(entries: ScreenplayEntry[]): Blob {
  const fields = ["Recorded (local)", "Recorded (UTC)", "Demo time (ms)", "Round time (ms)",
    "Map", "Handle", "Steam ID", "Line", "Type", "Clip ID", "Time source"];
  const data: (string | number | null | undefined)[][] = [];
  for (const entry of entries) {
    const row = entry.type === "voice" ? entry.line : entry.type === "chat" ? entry.chat : entry.event;
    const utc = utcInstant(row.recorded_at);
    const common = [utc ? localTimestamp(utc) : "", utc, row.demo_time_ms, row.round_time_ms, row.map];
    if (entry.type === "voice") {
      const line = entry.line;
      data.push([...common, line.speaker_name, line.steam_id, line.transcript, "Voice", line.clip_id, line.recorded_at_basis]);
    } else if (entry.type === "chat") {
      const chat = entry.chat;
      data.push([...common, chat.handle, chat.steam_id, chat.text, chatMarker(chat) + (chat.is_dead ? " · dead" : ""), "", ""]);
    } else {
      const action = eventAction(entry.event);
      if (action) data.push([...common, entry.event.actor_handle, entry.event.actor_steam_id, action, "Event", "", entry.event.recorded_at_basis]);
    }
  }
  // Handles, chat and dialogue can contain spreadsheet formulas, including after leading whitespace.
  const csv = Papa.unparse({ fields, data }, { escapeFormulae: /^\s*[=+@＝＋＠－-]|^[\t\r\n]/u });
  return new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
}
