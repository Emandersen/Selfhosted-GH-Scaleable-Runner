import type { TokenSource } from "./github-app.ts";
import type { Alert } from "./alerts.ts";
import type { Store } from "./db.ts";
import { GitHubAuthError, type GitHub, type RateLimit } from "./github.ts";
import type { LogBus } from "./logs.ts";
import { profileMatches, type Orchestrator } from "./orchestrator.ts";
import { AUTOSCALE_LABEL, type Profile, type QueuedJob, type Target } from "./types.ts";

/**
 * Whether a target should run a job: it must request self-hosted-autoscale (unless the target opted
 * into unlabelled jobs) and every requested label must be offered by the profile plus target aliases.
 */
export function wants(target: Target, profile: Profile, labels: string[]): boolean {
  if (!target.acceptUnlabelled && !labels.some((l) => l.toLowerCase() === AUTOSCALE_LABEL)) return false;
  return profileMatches(profile, labels, target.labelAliases);
}

const DISPATCH_TTL_MS = 10 * 60 * 1000;
const MAX_DISPATCH_ATTEMPTS = 3;
/** While webhooks arrive, polling is only a safety net. */
const WEBHOOK_HEALTHY_MS = 60 * 60 * 1000;
const SAFETY_NET_POLL_SEC = 30;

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
  /** job id -> dispatch attempts, so a job whose runner keeps dying is not retried forever */
  private attempts = new Map<number, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking: Promise<void> | null = null;
  private now: () => number;
  private webhookAt: number | null = null;
  private webhookCount = 0;

  constructor(private d: WatcherDeps) {
    this.now = d.now ?? Date.now;
    d.orch.onJobLost?.((jobId) => this.jobLost(jobId));
  }

  /** A runner died before picking up this job: make it eligible again (bounded). */
  jobLost(jobId: number): void {
    const n = this.attempts.get(jobId) ?? 0;
    if (n >= MAX_DISPATCH_ATTEMPTS) {
      this.d.logs.publish("orchestrator", `[ghaar] error: job ${jobId} lost its runner ${n} times; not retrying`);
      return;
    }
    this.dispatched.delete(jobId);
    this.d.logs.publish("orchestrator", `[ghaar] runner for job ${jobId} exited before starting it; will retry`);
  }

  webhookReceived(): void {
    this.webhookAt = this.now();
    this.webhookCount++;
  }

  /** A delivery arrived within the last hour, so GitHub can reach us. */
  webhooksHealthy(): boolean {
    return this.webhookAt !== null && this.now() - this.webhookAt < WEBHOOK_HEALTHY_MS;
  }

  /** Seconds between polls: the configured interval, relaxed to a safety net while webhooks are healthy. */
  pollSeconds(): number {
    const base = this.d.store.getSettings().pollInterval;
    return this.webhooksHealthy() ? Math.max(base, SAFETY_NET_POLL_SEC) : base;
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
      if (this.running) this.schedule(nextDelay(this.pollSeconds(), this.d.gh.rate, this.now()));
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
    for (const [id, at] of this.dispatched) {
      if (at < cutoff) {
        this.dispatched.delete(id);
        this.attempts.delete(id);
      }
    }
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
      await this.offer(target, profile, jobs);
    } catch (e) {
      await this.fail(target, e as Error);
    }
  }

  /** Dispatches queued jobs for a target (deduplicated, label-matched) until capacity is refused. */
  private async offer(target: Target, base: Profile, jobs: QueuedJob[]): Promise<void> {
    for (const job of jobs) {
      if (this.dispatched.has(job.id)) continue;
      const profile = job.fork ? this.forkProfile(target, base) : base;
      if (!profile) {
        // Remember it so the block is logged once, not on every poll.
        this.dispatched.set(job.id, this.now());
        this.d.logs.publish("orchestrator", `[ghaar] blocked fork PR job ${job.repo} › ${job.name} (fork policy: ${target.forkPolicy})`);
        continue;
      }
      if (!wants(target, profile, job.labels)) continue;
      this.dispatched.set(job.id, this.now());
      if (!(await this.d.orch.dispatch(target, job.id, profile.id, job.createdAt))) {
        this.dispatched.delete(job.id);
        break;
      }
      this.attempts.set(job.id, (this.attempts.get(job.id) ?? 0) + 1);
      this.d.logs.publish("orchestrator", `[ghaar] dispatched ${job.repo} › ${job.name}`);
    }
  }

  /** Profile to run a fork PR job on, or null when the target blocks fork PRs (the default). */
  private forkProfile(target: Target, base: Profile): Profile | null {
    if (target.forkPolicy === "allow") return base;
    if (target.forkPolicy === "profile" && target.forkProfileId !== null) return this.d.store.getProfile(target.forkProfileId);
    return null;
  }

  /**
   * Webhook fast path: dispatch straight from a `workflow_job.queued` payload. GitHub's REST listing lags
   * its webhooks by seconds, so polling on a webhook would usually find nothing yet.
   * Returns null when no enabled target serves the repo (or we are draining).
   */
  jobQueued(job: QueuedJob): Promise<void> | null {
    if (this.d.orch.draining || this.d.orch.stopping) return null;
    const owner = job.repo.split("/")[0];
    const targets = this.d.store.listTargets().filter((t) => t.enabled);
    const target = targets.find((t) => t.kind === "repo" && t.name === job.repo) ?? targets.find((t) => t.kind === "org" && t.name === owner);
    const profile = target && this.d.store.getProfile(target.profileId);
    // Label check before the fork lookup so unrelated jobs cost no API call.
    if (!target || !profile || !wants(target, profile, job.labels)) return null;
    return (async () => {
      // workflow_job payloads don't say whether the run is a fork PR; one lookup decides.
      const token = await this.d.tokens.get(target.credentialId);
      const fork = token ? await this.d.gh.runIsFork(token, job.repo, job.runId) : false;
      await this.offer(target, profile, [{ ...job, fork }]);
    })().catch((e: Error) => this.fail(target, e));
  }  private async fail(target: Target, e: Error): Promise<void> {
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
      api: { ...this.d.gh.stats, lastHour: this.d.gh.requestsLastHour() },
      webhook: { lastAt: this.webhookAt, count: this.webhookCount, healthy: this.webhooksHealthy() },
      pollSeconds: this.pollSeconds(),
    };
  }
}
