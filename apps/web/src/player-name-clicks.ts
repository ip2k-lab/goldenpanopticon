// What a player's name does on the transcript page: with the demo viewer closed it
// opens the profile in a new tab; with the viewer open a plain click spectates instead, because a name is
// easy to hit by mistake beside the voice line below it. `NAME_TABLE` is the whole behaviour, one action per
// name kind x viewer state x input. PlayerNameLink.vue runs it; TranscriptReader.vue provides the viewer.
//
// Kinds:
//   line          the name of a voice line (paper, mobile paper, table row), with a profile
//   line-unknown  the same, with no public Steam ID, so no profile to open
//   player        a name with a profile and no voice line: the cast list, a chat message, a table's event row
//   details       the Details panel's Player link. The panel is opened on purpose and has its own Play button,
//                 so its name stays a profile link: the way to a profile by touch or keyboard while watching
//   (Plain text, not controls: the names under STARRING on the cover, which the prepared sheets carry without a
//   profile, a name with neither a voice line nor a Steam ID, and names inside event prose.)
// Viewer: `open` is every sync phase but OFF. What a line or a follow does in each phase is table (iv) in
//   sync-controller.ts; CONN, LOAD, LOST and FAIL keep the intent, and no phase navigates.
// Inputs:
//   click      a click, tap or assistive-technology press with no modifier
//   enter, space   on the focused name
//   modified   Cmd, Ctrl, Shift or Alt with a click or Enter
//   middle     the middle button
//   menu       right click, the context-menu key, Shift+F10
//   held       the click after a long press that opened the paper's Details menu; the paper has prevented it
//   selection  a click whose own press selected text, or the second click of a double click (which selects a word
//              in a line, so the line ignores it; on a link the browser selects nothing)
// Actions:
//   native  the name does nothing itself, the browser and the paper do what they do: the link opens its
//           profile in a new tab (a new window for Shift), Space scrolls, `menu` opens the paper's Details
//           menu. With no profile there is no link, so nothing happens
//   line    exactly a click on the line in Playback mode, through the same function (TranscriptReader
//           `playLine`): a timed line seeks and follows, an untimed one pauses the viewer and plays its clip.
//           In Line and Words mode too, where a click on the dialogue itself edits the cart or the selection
//   follow  follow the player from the current moment, without a seek
//   none    swallowed
// A clicked name keeps the focus. In Playback the timeline's arrows, Home and End go on from its entry, as they do
// from a clicked line (ScreenplayDocument `timelineKey`).
import { inject, type InjectionKey, type Ref } from 'vue';
import { lineSeekTarget } from './sync-index.ts';
import type { TranscriptLine } from './transcript-state.ts';

export type NameKind = 'line' | 'line-unknown' | 'player' | 'details';
export type NameViewer = 'closed' | 'open';
export type NameInput = 'click' | 'enter' | 'space' | 'modified' | 'middle' | 'menu' | 'held' | 'selection';
export type NameAction = 'native' | 'line' | 'follow' | 'none';

const LINK: Record<NameInput, NameAction> =
  { click: 'native', enter: 'native', space: 'native', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'native' };
const LINE: Record<NameInput, NameAction> =
  { click: 'line', enter: 'line', space: 'line', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'none' };
const FOLLOW: Record<NameInput, NameAction> =
  { click: 'follow', enter: 'follow', space: 'follow', modified: 'native', middle: 'native', menu: 'native', held: 'none', selection: 'none' };
export const NAME_TABLE: Record<NameKind, Record<NameViewer, Record<NameInput, NameAction>>> = {
  line: { closed: LINK, open: LINE },
  'line-unknown': { closed: LINK, open: LINE },
  player: { closed: LINK, open: FOLLOW },
  details: { closed: LINK, open: LINK },
};

/** The viewer as the names see it; provided by the transcript page only. `timed`: a click on the line seeks the viewer. */
export type NameClicks = { open: Readonly<Ref<boolean>>; timed: (line: TranscriptLine) => boolean; playLine: (line: TranscriptLine) => void; follow: (steamId: string) => void };
export const nameClicksKey: InjectionKey<NameClicks> = Symbol('player name clicks');
/** Undefined outside the transcript page (the shared SpeakerIdentity keeps its ordinary link there). */
export const useNameClicks = () => inject(nameClicksKey, undefined);

export type NameTarget = { kind: NameKind; name: string; href?: string; line?: TranscriptLine };

export function nameKind(target: { href?: string; line?: TranscriptLine; details?: boolean }): NameKind {
  return target.details ? 'details' : !target.line ? 'player' : target.href ? 'line' : 'line-unknown';
}

type NameEvent = Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'defaultPrevented' | 'preventDefault'> & { key?: string; button?: number; detail?: number };

/** The input an event is, or undefined for a key the name does not use. */
export function nameInput(event: NameEvent, selecting: boolean): NameInput | undefined {
  if (event.key !== undefined && event.key !== 'Enter' && event.key !== ' ') return undefined;
  if (event.key === undefined && event.defaultPrevented) return 'held';
  if (event.button === 1) return 'middle';
  if (event.button === 2) return 'menu';
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return 'modified';
  if (event.key !== undefined) return event.key === 'Enter' ? 'enter' : 'space';
  const presses = event.detail ?? 0; // 0 for assistive technology and the keyboard.
  return presses > 1 || (selecting && presses > 0) ? 'selection' : 'click';
}

/** The SteamID64 at the end of a profile link, relative on the page or absolute in a prepared paper. */
export const profileId = (href: string | undefined) => href?.split('#speaker/')[1];

/** Run the table for one event on a name. */
export function activateName(target: NameTarget, event: NameEvent, clicks: NameClicks | undefined, selecting: boolean): NameAction {
  const input = nameInput(event, selecting);
  if (!input) return 'native';
  const action = NAME_TABLE[target.kind][clicks?.open.value ? 'open' : 'closed'][input];
  if (action === 'native') return action;
  event.preventDefault();
  if (action === 'line') clicks!.playLine(target.line!);
  else if (action === 'follow') clicks!.follow(profileId(target.href)!);
  return action;
}

/** The role and accessible name: the visible name first, then what a click does now. */
export function nameSemantics(target: NameTarget, open: boolean, timed: NameClicks['timed'] = line => !!lineSeekTarget(line)): { role?: 'button'; label?: string } {
  const action = NAME_TABLE[target.kind][open ? 'open' : 'closed'].click;
  if (action === 'line') return { role: 'button', label: `${target.name}, ${timed(target.line!) ? 'watch from this line' : 'play this line'}` };
  if (action === 'follow') return { role: 'button', label: `${target.name}, follow in the demo viewer` };
  return target.href ? { label: `${target.name}, profile, opens in a new tab` } : {};
}
