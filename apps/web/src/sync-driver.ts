// Runs the effects of the pure sync reducer (sync-controller.ts): one watchdog
// timer, messages to the viewer, and the page's own players. The page supplies
// the ports; this file holds no DOM.
import { initialSyncState, receive, reduce, type Command, type Effect, type SyncEvent, type SyncState } from './sync-controller.ts';

export type SyncPorts = {
  post: (msg: Command) => void;
  stopHostPlayers: () => void;
  stopLinePlayer: () => void;
  playClip: (clipId: string) => void;
  fetchIndex: () => void;
  /** The viewer's own mute control was used. */
  setMuted: (muted: boolean) => void;
  changed: (state: SyncState) => void;
  log?: (effect: Effect) => void;
  setTimeout?: (run: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
};

export class SyncDriver {
  state: SyncState = initialSyncState();
  private handle: unknown;
  private readonly ports: SyncPorts;
  constructor(ports: SyncPorts) { this.ports = ports; }

  dispatch(event: SyncEvent): void { this.apply(reduce(this.state, event)); }

  /** A message that passed the dock's origin and source check. */
  receive(raw: unknown): void { this.apply(receive(this.state, raw)); }

  private apply(step: { state: SyncState; effects: Effect[] }): void {
    this.state = step.state;
    this.ports.changed(step.state);
    for (const effect of step.effects) this.run(effect);
  }

  private run(effect: Effect): void {
    const set = this.ports.setTimeout ?? ((run: () => void, ms: number) => globalThis.setTimeout(run, ms));
    const clear = this.ports.clearTimeout ?? ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    switch (effect.type) {
      case 'send': this.ports.post(effect.msg); break;
      case 'timer':
        if (this.handle !== undefined) clear(this.handle);
        this.handle = set(() => { this.handle = undefined; this.dispatch({ type: 'TIMEOUT', token: effect.token }); }, effect.ms);
        break;
      case 'clearTimer':
        if (this.handle !== undefined) clear(this.handle);
        this.handle = undefined;
        break;
      case 'stopHostPlayers': this.ports.stopHostPlayers(); break;
      case 'stopLinePlayer': this.ports.stopLinePlayer(); break;
      case 'playClip': this.ports.playClip(effect.clipId); break;
      case 'fetchIndex': this.ports.fetchIndex(); break;
      case 'muted': this.ports.setMuted(effect.muted); break;
      // The iframe follows `state.mount` and the phase; OFF behaviour is the page's own.
      case 'mount': case 'remount': case 'unmount': case 'classic': break;
      case 'impossible': this.ports.log?.(effect); break;
    }
  }
}
