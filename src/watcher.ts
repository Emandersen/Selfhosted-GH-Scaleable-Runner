import type { TokenSource } from "./github-app.ts";
import type { Alert } from "./alerts.ts";
import type { Store } from "./db.ts";
import { GitHubAuthError, type GitHub, type RateLimit } from "./github.ts";
import type { LogBus } from "./logs.ts";
import { profileMatches, type Orchestrator } from "./orchestrator.ts";
import type { Target } from "./types.ts";

const DISPATCH_TTL_MS = 10 * 60 * 1000;

/** Polling delay in ms; backs off as the remaining API budget shrinks. */
export function nextDelay(baseSec: number, rate: RateLimit, now: number): number {
  const base = baseSec * 1000;
  if (rate.remaining === null || rate.limit === null) return base;
  if (rate.remaining <= 0 && rate.resetAt) return Math.max(base, rate.resetAt - now);
  const frac = rate.remaining / rate.limit;
  if (frac < 0.05) return base * 10;
  if (frac < 0.2) return base * 3;
  return base;
}

export interface WatcherDeps {
  store: Store;
  gh: GitHub;
  orch: Orchestrator;
  logs: LogBus;
  tokens: TokenSource;
  alert: (a: Alert) => Promise<unknown>;
  now?: () => number;
}

export class Watcher {
  running = false;
  lastPollAt: number | null = null;
  lastError: string | null = null;
  targetErrors = new Map<number, string>();
  /** job id -> time it was dispatched */
  private dispatched = new Map<number, number>();
  private authAlerted = new Set<number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking: Promise<void> | null = null;
  private now: () => number;

  constructor(private d: WatcherDeps) {
    this.now = d.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(async () => {
      await this.tick();
      if (this.running) this.schedule(nextDelay(this.d.store.getSettings().pollInterval, this.d.gh.rate, this.now()));
    }, ms);
  }

  /** One poll of every enabled target. Concurrent calls share the in-flight tick. */
  tick(only?: (t: Target) => boolean): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.pollAll(only).finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async pollAll(only?: (t: Target) => boolean): Promise<void> {
    if (this.d.orch.draining || this.d.orch.stopping) return;
    const targets = this.d.store.listTargets().filter((t) => t.enabled && (!only || only(t)));
    await Promise.all(targets.map((t) => this.pollTarget(t)));
    const cutoff = this.now() - DISPATCH_TTL_MS;
    for (const [id, at] of this.dispatched) if (at < cutoff) this.dispatched.delete(id);
    this.lastPollAt = this.now();
  }

  async pollTarget(target: Target): Promise<void> {
    let token: string | null;
    try {
      token = await this.d.tokens.get(target.credentialId);
    } catch (e) {
      return this.fail(target, e as Error);
    }
    const profile = this.d.store.getProfile(target.profileId);
    if (!token || !profile) {
      this.targetErrors.set(target.id, "missing credential or profile");
      return;
    }
    try {
      const jobs = await this.d.gh.listQueuedJobs(target, token);
      this.targetErrors.delete(target.id);
      this.authAlerted.delete(target.id);
      for (const job of jobs) {
        if (this.dispatched.has(job.id) || !profileMatches(profile, job.labels)) continue;
        if (!(await this.d.orch.dispatch(target))) break;
        this.dispatched.set(job.id, this.now());
        this.d.logs.publish("orchestrator", `[ghr] dispatched ${job.repo} › ${job.name}`);
      }
    } catch (e) {
      await this.fail(target, e as Error);
    }
  }

  private async fail(target: Target, e: Error): Promise<void> {
    this.targetErrors.set(target.id, e.message);
    this.lastError = `${target.name}: ${e.message}`;
    if (e instanceof GitHubAuthError && !this.authAlerted.has(target.id)) {
      this.authAlerted.add(target.id);
      await this.d.alert({ title: `GitHub credential expired or invalid`, message: `Target ${target.name}: ${e.message}` });
    }
  }

  status() {
    return {
      running: this.running,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      targetErrors: Object.fromEntries(this.targetErrors),
      rate: this.d.gh.rate,
    };
  }
}
