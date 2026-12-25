/**
 * Event-loop lag (#76): everything (UI, API, polling, dispatch) shares one thread, so any synchronous stall
 * freezes the web UI. A timer that should fire every `intervalMs` measures how late it actually ran; the lag is
 * shown in status/metrics and a stall logs one warning (not one per tick) with how long it lasted.
 */
export interface LagDeps {
  log: (line: string) => void;
  now?: () => number;
  intervalMs?: number;
  /** Lag that counts as a stall. */
  warnMs?: number;
}

export class LagMonitor {
  readonly intervalMs: number;
  private warnMs: number;
  private now: () => number;
  private last: number;
  private recent: [number, number][] = [];
  private stalled = false;

  constructor(private d: LagDeps) {
    this.now = d.now ?? performance.now.bind(performance);
    this.intervalMs = d.intervalMs ?? 500;
    this.warnMs = d.warnMs ?? 1000;
    this.last = this.now();
  }

  /** Starts measuring now (not at construction, which may be long before startup finishes). */
  start(): ReturnType<typeof setInterval> {
    this.last = this.now();
    return setInterval(this.tick.bind(this), this.intervalMs);
  }

  /** Called every intervalMs (see start). */
  tick(): void {
    const t = this.now();
    const lag = Math.max(0, t - this.last - this.intervalMs);
    this.last = t;
    this.recent.push([t, lag]);
    this.recent = this.recent.filter(([at]) => t - at <= 60_000);
    if (lag >= this.warnMs && !this.stalled) {
      this.stalled = true;
      this.d.log(`[ghaar] event loop stalled for ${(lag / 1000).toFixed(1)}s: the web UI and API were unresponsive meanwhile`);
    } else if (lag < this.warnMs) this.stalled = false;
  }

  /** Last lag and the worst in the past minute, in ms. */
  status(): { lagMs: number; maxLagMs: number } {
    return { lagMs: Math.round(this.recent.at(-1)?.[1] ?? 0), maxLagMs: Math.round(Math.max(0, ...this.recent.map(([, l]) => l))) };
  }
}
