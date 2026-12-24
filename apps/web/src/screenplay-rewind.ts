import type { ScreenplayLayout } from './screenplay-pdf';
import type { ScreenplayEntry } from './screenplay-state';
import type { TranscriptLine } from './transcript-state';

/** Pick a preceding voice near half a printable paper height behind the active
 * body fragment. Front matter and non-voice entries occupy space but cannot be
 * playback targets. A multi-paper line is never mistaken for a new recording. */
export function physicalRewindTarget(layout: Pick<ScreenplayLayout, "pages">, entries: readonly ScreenplayEntry[],
  clipId: string, displayedPage: number, printableHeight = 648): { line: TranscriptLine; page: number } | undefined {
  const fragments: { index: number; line: TranscriptLine; page: number; position: number }[] = [];
  for (let p = 0; p < layout.pages.length; p++) {
    for (const element of layout.pages[p].elements) {
      if (element.kind !== 'text' || element.part !== 'body' || element.entryIndex === null) continue;
      const entry = entries[element.entryIndex];
      if (entry?.type === 'voice') fragments.push({ index: element.entryIndex, line: entry.line,
        page: layout.pages[p].number, position: p * printableHeight + element.y });
    }
  }
  const matches = fragments.filter(f => f.line.clip_id === clipId);
  const active = matches.find(f => f.page === displayedPage) ?? matches[0];
  if (!active) return;
  const previous = fragments.filter(f => f.index < active.index && f.position < active.position);
  if (!previous.length) return { line: active.line, page: active.page };
  const desired = active.position - printableHeight / 2;
  const target = previous.filter(f => f.position <= desired).at(-1) ?? previous[0];
  return { line: target.line, page: target.page };
}
