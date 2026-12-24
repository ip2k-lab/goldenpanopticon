// The demo viewer's layouts: beside the page, theater (above it, in the page's flow) and full screen. A pure reducer;
// ReaderSpread.vue and ViewerDock.vue hold the DOM.
//
// `mode` is where the viewer is; `page` is the layout the reader chose in the page, remembered between visits and
// returned to from full screen. `wide` is separate from both: in a window too narrow for two columns, beside is drawn as
// a strip held above the page (`placement`), and the choice is kept for when the window grows.
//
// States x events. `ign` = nothing changes. "page" = the mode in `page`. Every cell is a case in test-viewer-layout.ts.
//
//                  | closed          | beside / theater     | entering               | full                 | filled
// -----------------+-----------------+----------------------+------------------------+----------------------+----------------
// open             | page            | ign: open            | ign                    | ign                  | ign
// close (1)        | ign             | closed               | closed                 | closed, exit         | closed
// choose beside or | ign: no buttons | that one, saved      | that one, saved (2)    | that one, saved,     | that one, saved
//  theater         |                 |                      |                        | exit                 |
// choose full,     | ign: no buttons | entering, request    | ign: already asked     | page, exit (3)       | page (3)
//  browser can     |                 |                      |                        |                      |
// choose full,     | ign: no buttons | filled               | ign: impossible        | page, exit (3)       | page (3)
//  browser cannot  |                 |                      |                        |                      |
// entered          | exit (2)        | exit (2)             | full                   | ign: told twice      | full (4)
// exited (5)       | ign             | ign                  | ign: an earlier exit   | page                 | ign: not its own
// refused          | ign: moved on   | ign: moved on        | filled                 | ign: an earlier ask  | ign
// escape           | ign             | ign: not ours        | ign: the browser's     | ign: the browser's,  | page
//                  |                 |                      |                        | `exited` follows     |
// width (wide or   | only `wide` changes, in every state: full screen changes the window's size too
//  narrow)         |
// remount (Retry)  | ign in every state: only the iframe's document is new
//
// (1) Close, another demo, a route change, the page going away. A reload starts at closed, with `page` from storage, so
//     full screen is never restored.
// (2) The browser answers later. A grant that comes after the reader has moved on is given back.
// (3) The pressed button again: the way back without a keyboard.
// (4) Asked twice, refused once and then granted.
// (5) Escape, F11, the browser's own button, the system: the browser only says that it happened.

export type PageLayout = 'beside' | 'theater';
export type Layout = PageLayout | 'full';
export type LayoutMode = 'closed' | PageLayout | 'entering' | 'full' | 'filled';
export type LayoutState = { mode: LayoutMode; page: PageLayout; wide: boolean };
export type LayoutEvent =
  | { type: 'open' | 'close' | 'entered' | 'exited' | 'refused' | 'escape' | 'remount' }
  /** `api`: the browser can make an element full screen (not on an iPhone). */
  | { type: 'choose'; layout: Layout; api: boolean }
  | { type: 'width'; wide: boolean };
/** `save`: the page layout to remember. `effect`: ask the browser for full screen, or leave it. */
export type LayoutStep = { state: LayoutState; save?: PageLayout; effect?: 'request' | 'exit' };

export const initialLayout = (page: PageLayout | null, wide: boolean): LayoutState => ({ mode: 'closed', page: page ?? 'beside', wide });

export function reduceLayout(state: LayoutState, event: LayoutEvent): LayoutStep {
  const { mode, page } = state;
  const to = (next: LayoutMode): LayoutStep => ({ state: { ...state, mode: next }, ...(mode === 'full' && { effect: 'exit' as const }) });
  switch (event.type) {
    case 'open': return mode === 'closed' ? to(page) : { state };
    case 'close': return mode === 'closed' ? { state } : to('closed');
    case 'choose': {
      if (mode === 'closed') return { state };
      const { layout } = event;
      if (layout !== 'full') { const step = to(layout); return { ...step, state: { ...step.state, page: layout }, save: layout }; }
      if (mode === 'entering') return { state };
      if (mode === 'full' || mode === 'filled') return to(page);
      return event.api ? { ...to('entering'), effect: 'request' } : to('filled');
    }
    case 'entered':
      if (mode === 'full') return { state };
      return mode === 'entering' || mode === 'filled' ? to('full') : { state, effect: 'exit' };
    case 'exited': return mode === 'full' ? { state: { ...state, mode: page } } : { state };
    case 'refused': return mode === 'entering' ? to('filled') : { state };
    case 'escape': return mode === 'filled' ? to(page) : { state };
    case 'width': return { state: { ...state, wide: event.wide } };
    case 'remount': return { state };
  }
}

export type Placement = 'closed' | 'beside' | 'strip' | 'theater' | 'full';
/** Where the page keeps the viewer's room: also what is under it in full screen. */
export const pagePlacement = ({ mode, page, wide }: LayoutState): Placement =>
  mode === 'closed' ? 'closed' : page === 'theater' ? 'theater' : wide ? 'beside' : 'strip';
/** How the viewer is drawn. Until the browser grants full screen it stays as it was. */
export const placement = (state: LayoutState): Placement =>
  state.mode === 'full' || state.mode === 'filled' ? 'full' : pagePlacement(state);
/** A stored choice, or null for anything that is not one. */
export const parseLayout = (raw: string | null): PageLayout | null => raw === 'beside' || raw === 'theater' ? raw : null;

type Span = { left: number; top: number; right: number; bottom: number };
const GAP = 16;
/**
 * How far to scroll (down is positive) so the whole spoken line is in the window and below the strip (null: nothing covers
 * the page). 0 when it is, and when it does not fit there. Applying the answer and asking again gives 0.
 */
export function revealDelta(line: Span, strip: Span | null, visible: { top: number; bottom: number }): number {
  const height = line.bottom - line.top;
  // The page's own scroll brings in the speaker's name; the words under it may still be past the window's edge.
  const into = line.top < visible.bottom && line.bottom > visible.bottom && height <= visible.bottom - visible.top ? Math.ceil(line.bottom - visible.bottom) : 0;
  if (!strip || line.right <= strip.left || line.left >= strip.right || line.bottom - into <= strip.top || line.top - into >= strip.bottom) return into;
  return visible.bottom - strip.bottom - GAP >= height ? Math.floor(line.top - strip.bottom - GAP) : 0;
}
