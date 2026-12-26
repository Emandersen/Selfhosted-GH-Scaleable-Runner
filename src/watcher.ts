import type { TokenSource } from "./github-app.ts";
import type { Alert } from "./alerts.ts";
import { utcDay, type Store } from "./db.ts";
import { GitHubAuthError, rateKey, type GitHub, type RateLimit } from "./github.ts";
import type { LogBus } from "./logs.ts";
import { splitSized } from "./runner-spec.ts";
import { profileMatches, type Orchestrator } from "./orchestrator.ts";
import { AUTOSCALE_LABEL, type Profile, type QueuedJob, type Target } from "./types.ts";

/**
 * Whether a target should run a job: it must request self-hosted-autoscale (unless the target opted
 * into unlabelled jobs) and every requested label must be offered by the profile plus target aliases.
 */
export function wants(target: Target, profile: Profile, labels: string[], hostLabelSets?: string[][], sized = false): boolean {
  if (!target.acceptUnlabelled && !labels.some((l) => l.toLowerCase() === AUTOSCALE_LABEL)) return false;
  // cpu-<n> / mem-<n>g size the runner instead of selecting a profile (#53)
  return profileMatches(profile, splitSized(labels, sized).rest, target.labelAliases, hostLabelSets);
}

/** Whether a branch matches a glob where `*` matches anything (including `/`). */
export function branchMatches(pattern: string, branch: string): boolean {
  const re = pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${re}$`).test(branch);
}

/** 1 for jobs on the target's priority branches (never PR jobs), else 0. */
export function jobPriority(target: Target, job: QueuedJob): number {
  if (job.event?.startsWith("pull_request") || job.branch === undefined) return 0;
  return target.priorityBranches.some((p) => branchMatches(p, job.branch!)) ? 1 : 0;
}

interface Candidate {
  target: Target;
  profile: Profile;
  job: QueuedJob;
}

/** Dispatch order across all targets: priority first, then oldest first (unknown age last). */
export function byPriorityThenAge(a: Candidate, b: Candidate): number {
  return jobPriority(b.target, b.job) - jobPriority(a.target, a.job) || (a.job.createdAt ?? Infinity) - (b.job.createdAt ?? Infinity) || a.job.id - b.job.id;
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
  /** Target behind lastError: the banner clears once that target recovers or is removed. */
  private lastErrorTarget: number | null = null;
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
  /** High-priority jobs the last poll could not place; webhook jobs of lower priority wait behind them. */
  private backlog = new Set<number>();
  /** Jobs held for expensive power (#57): job id → when first seen + why (shown on the dashboard). */
  /** "targetId:day" of targets held over their daily quota (alerted once per day). */
  private quotaHeld = new Set<string>();

  constructor(private d: WatcherDeps) {
    this.now = d.now ?? Date.now;
    d.orch.onJobLost?.((jobId) => this.jobLost(jobId));
    d.orch.onJobReleased?.((jobId) => this.jobReleased(jobId));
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

  /**
   * The runner spawned for this job ran some job and exited. If GitHub gave it another one, this job is still
   * queued and must be dispatchable again now, not after DISPATCH_TTL_MS (#69). Not a lost attempt.
   */
  jobReleased(jobId: number): void {
    this.dispatched.delete(jobId);
    this.attempts.delete(jobId);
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
      // A throw here would be an unhandled rejection, which ends the whole process: never let one escape.
      try {
        await this.tick();
      } catch (e) {
        this.d.logs.publish("orchestrator", `[ghaar] error: poll failed: ${(e as Error).message}`);
      }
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
    // Disabled or deleted targets are no longer polled, so their errors would never clear.
    if (!only) for (const id of this.targetErrors.keys()) if (!targets.some((t) => t.id === id)) this.targetErrors.delete(id);
    const found = await Promise.all(targets.map((t) => this.fetchTarget(t)));
    // GitHub has answered: that's the poll. Starting runners below can take a while in a burst.
    this.lastPollAt = this.now();
    this.backlog = await this.offer(found.flat());
    const cutoff = this.now() - DISPATCH_TTL_MS;
    for (const [id, at] of this.dispatched) {
      if (at < cutoff) {
        this.dispatched.delete(id);
        this.attempts.delete(id);
      }
    }
    this.round++;
    await this.checkRates();
  }

  async pollTarget(target: Target): Promise<void> {
    await this.offer(await this.fetchTarget(target));
  }

  /** Queued jobs for a target, as dispatch candidates (empty on error, which is recorded). */
  private async fetchTarget(target: Target): Promise<Candidate[]> {
    let token: string | null;
    try {
      token = await this.d.tokens.get(target.credentialId);
    } catch (e) {
      await this.fail(target, e as Error);
      return [];
    }
    const profile = this.d.store.getProfile(target.profileId);
    if (!token || !profile) {
      this.targetErrors.set(target.id, "missing credential or profile");
      return [];
    }
    this.credKeys.set(target.credentialId, rateKey(token));
    if (this.rateSkip(rateKey(token))) return [];
    try {
      const jobs = await this.d.gh.listQueuedJobs(target, token);
      this.targetErrors.delete(target.id);
      this.authAlerted.delete(target.id);
      return jobs.map((job) => ({ target, profile, job }));
    } catch (e) {
      await this.fail(target, e as Error);
      return [];
    }
  }

  /**
   * Dispatches queued jobs (deduplicated, label-matched) in priority-then-age order. Once a target refuses
   * (its own or the global cap), its remaining jobs wait for the next poll.
   */
  private async offer(candidates: Candidate[]): Promise<Set<number>> {
    const full = new Set<number>();
    const backlog = new Set<number>();
    for (const { target, profile: base, job } of [...candidates].sort(byPriorityThenAge)) {
      if (this.dispatched.has(job.id)) continue;
      if (full.has(target.id)) {
        if (jobPriority(target, job)) backlog.add(job.id);
        continue;
      }
      const profile = job.fork ? this.forkProfile(target, base) : base;
      if (!profile) {
        // Remember it so the block is logged once, not on every poll.
        this.dispatched.set(job.id, this.now());
        this.d.logs.publish("orchestrator", `[ghaar] blocked fork PR job ${job.repo} › ${job.name} (fork policy: ${target.forkPolicy})`);
        continue;
      }
      if (!wants(target, profile, job.labels, this.hostLabels(), this.d.store.getSettings().sizedLabels)) continue;
      if (await this.overQuota(target)) {
        full.add(target.id);
        continue;
      }
      this.dispatched.set(job.id, this.now());
      let ok: boolean;
      try {
        ok = await this.d.orch.dispatch(target, job.id, profile.id, job.createdAt, job.labels, job.name);
      } catch (e) {
        // e.g. GitHub refused the runner token: record it on the target, try the job again next poll
        this.dispatched.delete(job.id);
        await this.fail(target, e as Error);
        continue;
      }
      if (!ok) {
        this.dispatched.delete(job.id);
        full.add(target.id);
        if (jobPriority(target, job)) backlog.add(job.id);
        continue;
      }
      this.attempts.set(job.id, (this.attempts.get(job.id) ?? 0) + 1);
      this.d.logs.publish("orchestrator", `[ghaar] dispatched ${job.repo} › ${job.name}`);
    }
    return backlog;
  }

  // ---------- GitHub rate limits (#68) ----------
  /** credential id → rateKey of its token (tokens themselves are never kept) */
  private credKeys = new Map<number | null, string>();
  private round = 0;
  /** per rateKey: (time, remaining) samples for the exhaustion projection, and which alerts are out */
  private rateSamples = new Map<string, [number, number][]>();
  private rateAlerted = new Map<string, { low: boolean; blocked: boolean }>();

  /**
   * Whether to skip polling a credential's targets this round: in a retry-after back-off always; below 5% left only
   * webhook-backed targets wait (webhooks still deliver their jobs), others poll every 3rd round; below 20% poll every
   * 2nd round (3rd with healthy webhooks). Back to every round after GitHub's reset.
   */
  private rateSkip(key: string): boolean {
    if ((this.d.gh.blocked.get(key) ?? 0) > this.now()) return true;
    const r = this.d.gh.rates.get(key);
    if (!r?.limit || r.remaining === null || (r.resetAt !== null && r.resetAt <= this.now())) return false;
    const left = r.remaining / r.limit;
    if (left < 0.05) return this.webhooksHealthy() || this.round % 3 !== 0;
    if (left < 0.2) return this.round % (this.webhooksHealthy() ? 3 : 2) !== 0;
    return false;
  }

  /** Remaining quota per credential with a projection of when it runs out at the current pace. */
  rateLimits(): { credentialId: number | null; name: string; remaining: number | null; limit: number | null; resetAt: number | null; blockedUntil: number | null; exhaustAt: number | null }[] {
    const names = new Map(this.d.store.listCredentials().map((c) => [c.id, c.name]));
    return [...this.credKeys].map(([id, key]) => {
      const r = this.d.gh.rates.get(key);
      const s = this.rateSamples.get(key) ?? [];
      let exhaustAt: number | null = null;
      if (r?.remaining != null && s.length >= 2) {
        const [[t0, r0], [t1, r1]] = [s[0]!, s.at(-1)!];
        const perMs = (r0 - r1) / (t1 - t0);
        if (perMs > 0) {
          const at = this.now() + r.remaining / perMs;
          exhaustAt = r.resetAt !== null && at >= r.resetAt ? null : Math.round(at);
        }
      }
      const blocked = this.d.gh.blocked.get(key) ?? null;
      return { credentialId: id, name: names.get(id as number) ?? "(unknown)", remaining: r?.remaining ?? null, limit: r?.limit ?? null, resetAt: r?.resetAt ?? null, blockedUntil: blocked !== null && blocked > this.now() ? blocked : null, exhaustAt };
    });
  }

  /** One warning (below RATE_ALERT_PCT, or a secondary limit) and one recovery per credential. */
  private async checkRates(): Promise<void> {
    const pct = this.d.store.getSettings().rateAlertPct;
    for (const [id, key] of this.credKeys) {
      const r = this.d.gh.rates.get(key);
      if (r?.remaining != null) this.rateSamples.set(key, [...(this.rateSamples.get(key) ?? []), [this.now(), r.remaining] as [number, number]].filter(([t]) => t > this.now() - 10 * 60_000));
      const st = this.rateAlerted.get(key) ?? { low: false, blocked: false };
      const name = this.d.store.listCredentials().find((c) => c.id === id)?.name ?? `credential ${id}`;
      const left = r?.limit && r.remaining !== null ? (r.remaining / r.limit) * 100 : 100;
      const reset = r?.resetAt ? new Date(r.resetAt).toISOString().slice(11, 16) : "?";
      if (!st.low && left < pct) {
        st.low = true;
        await this.d.alert({ title: "GitHub API quota running low", message: `${name}: ${r!.remaining} of ${r!.limit} requests left (resets ${reset} UTC). GHAAR is polling less often; webhooks keep jobs flowing.`, severity: "warning" });
      } else if (st.low && left >= Math.min(100, pct * 2)) {
        st.low = false;
        await this.d.alert({ title: "GitHub API quota recovered", message: `${name}: ${r!.remaining} of ${r!.limit} requests left.`, severity: "info" });
      }
      const blocked = (this.d.gh.blocked.get(key) ?? 0) > this.now();
      if (!st.blocked && blocked) {
        st.blocked = true;
        await this.d.alert({ title: "GitHub secondary rate limit", message: `${name}: GitHub asked GHAAR to wait until ${new Date(this.d.gh.blocked.get(key)!).toISOString().slice(11, 19)} UTC; polling for it is paused.`, severity: "warning" });
      } else if (st.blocked && !blocked) {
        st.blocked = false;
        await this.d.alert({ title: "GitHub rate limit lifted", message: `${name}: polling again.`, severity: "info" });
      }
      this.rateAlerted.set(key, st);
    }
  }

  /** Whether the target used up today's runner-minutes; alerts once per target and day. */
  private async overQuota(target: Target): Promise<boolean> {
    if (!target.dailyMinutes) return false;
    const used = this.d.store.usageSeconds(target.name, this.now()) / 60;
    if (used < target.dailyMinutes) return false;
    const key = `${target.id}:${utcDay(this.now())}`;
    if (!this.quotaHeld.has(key)) {
      this.quotaHeld.add(key);
      const msg = `${target.name} used ${Math.round(used)} of its ${target.dailyMinutes} runner-minutes today (UTC); jobs stay queued until tomorrow or a higher quota`;
      this.d.logs.publish("orchestrator", `[ghaar] quota: ${msg}`);
      await this.d.alert({ title: "Daily quota reached", message: msg });
    }
    return true;
  }

  /** Label sets of the online hosts (arch, node labels), or undefined for the plain local x64 default. */
  private hostLabels(): string[][] | undefined {
    return this.d.orch.hostLabelSets?.();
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
    if (!target || !profile || !wants(target, profile, job.labels, this.hostLabels(), this.d.store.getSettings().sizedLabels)) return null;
    if (!jobPriority(target, job) && [...this.backlog].some((id) => !this.dispatched.has(id))) {
      this.d.logs.publish("orchestrator", `[ghaar] ${job.repo} › ${job.name} waits behind higher-priority jobs`);
      return null;
    }
    return (async () => {
      // workflow_job payloads don't say whether the run is a fork PR; one lookup decides.
      const token = await this.d.tokens.get(target.credentialId);
      const fork = token ? await this.d.gh.runIsFork(token, job.repo, job.runId) : false;
      for (const id of await this.offer([{ target, profile, job: { ...job, fork } }])) this.backlog.add(id);
    })().catch((e: Error) => this.fail(target, e));
  }  private async fail(target: Target, e: Error): Promise<void> {
    this.targetErrors.set(target.id, e.message);
    this.lastError = `${target.name}: ${e.message}`;
    this.lastErrorTarget = target.id;
    if (e instanceof GitHubAuthError && !this.authAlerted.has(target.id)) {
      this.authAlerted.add(target.id);
      await this.d.alert({ title: `GitHub credential expired or invalid`, message: `Target ${target.name}: ${e.message}` });
    }
  }

  status() {
    return {
      running: this.running,
      lastPollAt: this.lastPollAt,
      lastError: this.lastErrorTarget !== null && this.targetErrors.has(this.lastErrorTarget) ? this.lastError : null,
      targetErrors: Object.fromEntries(this.targetErrors),
      rate: this.d.gh.rate,
      api: { ...this.d.gh.stats, lastHour: this.d.gh.requestsLastHour() },
      webhook: { lastAt: this.webhookAt, count: this.webhookCount, healthy: this.webhooksHealthy() },
      pollSeconds: this.pollSeconds(),
      rateLimits: this.rateLimits(),
    };
  }

}
