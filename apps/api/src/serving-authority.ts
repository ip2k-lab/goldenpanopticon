import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { startSpan } from '@sentry/node';

/** A committed, policy-filtered identity and its remaining lifetime at the DB. */
export type AuthorityObservation = {
  visibility: string;
  databaseNow: number;
  freshUntil: number;
};

/** One process owns one incarnation. A missed deadline never reuses it. */
export class ServingAuthority {
  private readonly boot = randomBytes(32).toString('hex');
  private incarnation = 0;
  private visibility?: string;
  private deadline = 0;
  private wallDeadline = 0;
  private lastWall = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private inflight?: Promise<string>;
  private readonly streams = new Set<() => void>();

  private readonly read: () => Promise<AuthorityObservation>;
  private readonly now: () => number;
  private readonly wall: () => number;

  constructor(read: () => Promise<AuthorityObservation>,
    now: () => number = () => performance.now(), wall: () => number = () => Date.now(),
    private readonly streamPollMs: number = 1000,
    readonly tracksClipContent: boolean = false) {
    this.read = read;
    this.now = now;
    this.wall = wall;
  }

  private invalidate() {
    this.incarnation++;
    this.deadline = 0;
    this.wallDeadline = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    for (const stop of this.streams) {
      try { stop(); } catch { /* Continue closing the remaining streams. */ }
    }
    this.streams.clear();
  }

  private identity() {
    const digest = createHash('sha256').update(JSON.stringify([
      this.boot, this.incarnation, this.visibility,
    ])).digest('hex');
    return (BigInt(`0x${digest}`) + (1n << 256n)).toString();
  }

  /** Single-flight reads prevent an older database response replacing a newer one. */
  current(): Promise<string> {
    return startSpan({ name: this.inflight ? 'serving.authority.wait' : 'serving.authority.read',
      op: 'serving.authority', onlyIfParent: true }, () => this.observe());
  }

  private observe(): Promise<string> {
    if (this.inflight) return this.inflight;
    const started = this.now();
    const wallStarted = this.wall();
    this.inflight = (async () => {
      try {
        const record = await this.read();
        const observed = this.now();
        const wallObserved = this.wall();
        if (!record.visibility || !Number.isFinite(record.databaseNow) ||
            !Number.isFinite(record.freshUntil) || observed < started || wallObserved < wallStarted ||
            (this.lastWall && wallObserved < this.lastWall)) throw new Error('Serving authority unavailable');
        // Subtract the whole query duration: the DB timestamp could have been
        // obtained at any point during the round trip.
        // PostgreSQL timestamps can have finer precision than JavaScript Date.
        // Leave a small guard for rounding at both ends of the interval.
        const remaining = record.freshUntil - record.databaseNow - Math.max(observed - started, wallObserved - wallStarted) - 2;
        if (remaining <= 0) throw new Error('Serving authority expired');
        if (this.deadline && (observed >= this.deadline || wallObserved >= this.wallDeadline)) this.invalidate();
        if (this.visibility !== undefined && this.visibility !== record.visibility) this.invalidate();
        this.visibility = record.visibility;
        this.deadline = observed + remaining;
        this.wallDeadline = wallObserved + remaining;
        this.lastWall = wallObserved;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.invalidate(), Math.min(2_147_483_647, Math.max(0, remaining)));
        this.timer.unref();
        return this.identity();
      } catch (error) {
        this.invalidate();
        throw error;
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }

  /** Check the exact incarnation immediately before delivering protected data. */
  assertCurrent(expected: string) {
    if (!this.deadline || this.now() >= this.deadline || this.wall() >= this.wallDeadline || this.wall() < this.lastWall) {
      this.invalidate();
      throw new Error('Serving authority expired');
    }
    if (expected !== this.identity()) throw new Error('Serving authority changed');
  }

  registerStream(expected: string, stop: () => void) {
    this.assertCurrent(expected);
    this.streams.add(stop);
    this.pollStreams();
    return () => {
      this.streams.delete(stop);
      if (!this.streams.size && this.pollTimer) {
        clearTimeout(this.pollTimer);
        this.pollTimer = undefined;
      }
    };
  }

  private pollStreams() {
    if (this.pollTimer || !this.streams.size) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.current().catch(() => {}).finally(() => this.pollStreams());
    }, this.streamPollMs);
    this.pollTimer.unref();
  }
}
