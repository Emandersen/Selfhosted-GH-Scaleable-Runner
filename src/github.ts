import { createHash } from "node:crypto";
import type { QueuedJob, Target } from "./types.ts";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubAuthError extends Error {
  constructor(message: string) {
    super(message);
  }
}
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface RateLimit {
  remaining: number | null;
  limit: number | null;
  resetAt: number | null;
}

export interface TokenCheck {
  ok: boolean;
  login?: string;
  scopes?: string;
  message: string;
}

const ORG_REPO_TTL_MS = 5 * 60 * 1000;
const ETAG_CACHE_MAX = 2000;

/**
 * JSON.parse that keeps integer ids beyond Number.MAX_SAFE_INTEGER exact by turning them into strings.
 * GitHub webhook delivery ids (~3.9e18) are already past 2^53; rounding them breaks redelivery.
 */
export function parseGitHubJson(text: string): unknown {
  return JSON.parse(text.replace(/("(?:id|[a-z_]+_id)"\s*:\s*)(\d{16,})(?=\s*[,}\]])/g, (m, key: string, digits: string) =>
    Number.isSafeInteger(Number(digits)) ? m : `${key}"${digits}"`,
  ));
}

interface WorkflowRun {
  id: number;
  status?: string;
  event?: string;
  head_branch?: string | null;
  head_repository?: { full_name: string } | null;
}

/**
 * A `pull_request` run whose head lives in another repository runs untrusted code. (`pull_request_target`
 * runs the base repo's workflow by design and is treated as trusted, like on GitHub-hosted runners.)
 */
export function isForkRun(run: WorkflowRun, repo: string): boolean {
  return run.event === "pull_request" && !!run.head_repository && run.head_repository.full_name !== repo;
}

/** Branch and event of a run, for priority lanes. */
function runInfo(run: WorkflowRun): { branch?: string; event?: string } {
  return { ...(run.head_branch ? { branch: run.head_branch } : {}), ...(run.event ? { event: run.event } : {}) };
}

/** A short, non-reversible id for a token: rate limits are tracked per credential without keeping tokens (#68). */
export function rateKey(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

/** GitHub's secondary rate limit (or a 429): back off until `retryAt` (#68). */
export class GitHubRateLimitError extends GitHubError {
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message, 429);
  }
}

export class GitHub {
  rate: RateLimit = { remaining: null, limit: null, resetAt: null };
  /** Latest rate-limit headers per credential (rateKey) and when they were seen (#68). */
  readonly rates = new Map<string, RateLimit & { seenAt: number }>();
  /** Credentials in a secondary-rate-limit back-off: rateKey → retry time (#68). */
  readonly blocked = new Map<string, number>();
  /** Request counters; `notModified` are 304s, which GitHub does not count against the rate limit. */
  stats = { requests: 0, notModified: 0 };
  /** timestamps of billed (non-304) requests in the last hour */
  private billed: number[] = [];
  /** path -> last ETag + body, for conditional GETs (insertion-ordered for LRU eviction). */
  private etags = new Map<string, { etag: string; body: unknown }>();
  private orgRepos = new Map<string, { at: number; repos: string[] }>();

  constructor(
    private fetchFn: FetchFn,
    private api = "https://api.github.com",
    private now: () => number = Date.now,
  ) {}

  async request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
    const key = rateKey(token);
    const until = this.blocked.get(key);
    if (until !== undefined && until > this.now()) throw new GitHubRateLimitError(`GitHub rate limit: waiting until ${new Date(until).toISOString()} (retry-after)`, until);
    const get = (init.method ?? "GET") === "GET";
    const cached = get ? this.etags.get(path) : undefined;
    this.stats.requests++;
    const res = await this.fetchFn(`${this.api}${path}`, {
      ...init,
      headers: {
        ...(cached ? { "If-None-Match": cached.etag } : {}),
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ghaar",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining !== null) {
      this.rate = {
        remaining: Number(remaining),
        limit: Number(res.headers.get("x-ratelimit-limit")),
        resetAt: Number(res.headers.get("x-ratelimit-reset")) * 1000,
      };
      this.rates.set(key, { ...this.rate, seenAt: this.now() });
    }
    if (res.status === 429 || (res.status === 403 && (res.headers.has("retry-after") || remaining === "0"))) {
      // Secondary limit (retry-after) or primary exhausted (wait for reset): stop calling until then.
      const after = Number(res.headers.get("retry-after"));
      const retryAt = Number.isFinite(after) && after > 0 ? this.now() + after * 1000 : remaining === "0" && this.rate.resetAt ? this.rate.resetAt : this.now() + 60_000;
      this.blocked.set(key, retryAt);
      throw new GitHubRateLimitError(`GitHub rate limit (${res.status}) for ${path}: retry after ${new Date(retryAt).toISOString()}`, retryAt);
    }
    this.blocked.delete(key);
    if (res.status !== 304) this.billed.push(this.now());
    if (res.status === 304 && cached) {
      this.stats.notModified++;
      // refresh LRU position
      this.etags.delete(path);
      this.etags.set(path, cached);
      return cached.body as T;
    }
    if (res.status === 401) throw new GitHubAuthError(`GitHub rejected the token for ${path}`);
    if (!res.ok) throw new GitHubError(`GitHub ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`, res.status);
    const text = res.status === 204 ? "" : await res.text();
    const body = text ? parseGitHubJson(text) : null; // e.g. 201 with an empty body (job rerun)
    const etag = res.headers.get("etag");
    if (get && etag) {
      this.etags.delete(path);
      this.etags.set(path, { etag, body });
      if (this.etags.size > ETAG_CACHE_MAX) this.etags.delete(this.etags.keys().next().value!);
    }
    return body as T;
  }

  /** Billed API requests in the last 60 minutes (304s are free and excluded). */
  requestsLastHour(): number {
    const cutoff = this.now() - 3_600_000;
    while (this.billed.length && this.billed[0]! < cutoff) this.billed.shift();
    return this.billed.length;
  }

  async reposFor(target: Target, token: string): Promise<string[]> {
    if (target.kind === "repo") return [target.name];
    const cached = this.orgRepos.get(target.name);
    if (cached && this.now() - cached.at < ORG_REPO_TTL_MS) return cached.repos;
    const repos = token.startsWith("ghs_") ? await this.installationOrgRepos(target.name, token) : await this.listOrgRepos(target.name, token);
    this.orgRepos.set(target.name, { at: this.now(), repos });
    return repos;
  }

  /** Every non-archived repo of an org the token can see (PATs). */
  private async listOrgRepos(org: string, token: string): Promise<string[]> {
    const repos: string[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.request<{ full_name: string; archived: boolean }[]>(token, `/orgs/${org}/repos?per_page=100&page=${page}`);
      repos.push(...batch.filter((r) => !r.archived).map((r) => r.full_name));
      if (batch.length < 100) break;
    }
    return repos;
  }

  /**
   * An App installation token sees the org's public repos via /orgs/{org}/repos even when only some repos were
   * selected; /installation/repositories is exactly the selection (#2).
   */
  private async installationOrgRepos(org: string, token: string): Promise<string[]> {
    const repos: string[] = [];
    for (let page = 1; ; page++) {
      const r = await this.request<{ repositories: { full_name: string; archived: boolean; owner: { login: string } }[] }>(
        token,
        `/installation/repositories?per_page=100&page=${page}`,
      );
      repos.push(...r.repositories.filter((x) => !x.archived && x.owner.login.toLowerCase() === org.toLowerCase()).map((x) => x.full_name));
      if (r.repositories.length < 100) break;
    }
    return repos;
  }

  /** Queued jobs on the target (label matching is per target, in the watcher). */
  async listQueuedJobs(target: Target, token: string): Promise<QueuedJob[]> {
    const repos = await this.reposFor(target, token);
    const perRepo = await Promise.all(
      repos.map(async (repo) => {
        // ?status=queued is served from an index that can lag for many minutes; the unfiltered newest runs are
        // current, and a run in progress can still have queued (e.g. matrix) jobs (#71).
        const [queued, recent] = await Promise.all([
          this.request<{ workflow_runs: WorkflowRun[] }>(token, `/repos/${repo}/actions/runs?status=queued&per_page=50`),
          this.request<{ workflow_runs: WorkflowRun[] }>(token, `/repos/${repo}/actions/runs?per_page=20`),
        ]);
        const runs = new Map(queued.workflow_runs.map((r) => [r.id, r]));
        for (const r of recent.workflow_runs) if ((r.status === "queued" || r.status === "in_progress") && !runs.has(r.id)) runs.set(r.id, r);
        const jobs = await Promise.all(
          [...runs.values()].map(async (run) => ({
            fork: isForkRun(run, repo),
            run,
            jobs: (
              await this.request<{ jobs: { id: number; run_id: number; name: string; status: string; labels: string[]; created_at?: string }[] }>(
                token,
                `/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
              )
            ).jobs,
          })),
        );
        return jobs.flatMap((r) =>
          r.jobs
            .filter((job) => job.status === "queued")
            .map((job) => ({ id: job.id, runId: job.run_id, name: job.name, repo, labels: job.labels, fork: r.fork, ...runInfo(r.run), ...(job.created_at ? { createdAt: Date.parse(job.created_at) } : {}) })),
        );
      }),
    );
    return perRepo.flat();
  }

  /** Whether a run is a pull request from a fork (webhook payloads don't say; one lookup). */
  async runIsFork(token: string, repo: string, runId: number): Promise<boolean> {
    return isForkRun(await this.request<WorkflowRun>(token, `/repos/${repo}/actions/runs/${runId}`), repo);
  }

  /** The job a given runner ran (a JIT runner may take any matching queued job, not the one we saw). */
  async findJobByRunner(token: string, target: Target, runnerName: string): Promise<{ id: number; repo: string; status: string } | null> {
    for (const repo of await this.reposFor(target, token)) {
      const runs = await this.request<{ workflow_runs: { id: number }[] }>(token, `/repos/${repo}/actions/runs?per_page=10`);
      for (const run of runs.workflow_runs) {
        const jobs = await this.request<{ jobs: { id: number; status: string; runner_name: string | null }[] }>(
          token,
          `/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
        );
        const job = jobs.jobs.find((j) => j.runner_name === runnerName);
        if (job) return { id: job.id, repo, status: job.status };
      }
    }
    return null;
  }

  /** A job's plain-text log (GitHub redirects to short-lived blob storage). */
  async jobLog(token: string, repo: string, jobId: number): Promise<string> {
    const res = await this.fetchFn(`${this.api}/repos/${repo}/actions/jobs/${jobId}/logs`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "ghaar" } });
    if (!res.ok) throw new GitHubError(`GitHub ${res.status} for the log of job ${jobId}`, res.status);
    return res.text();
  }

  async rerunJob(token: string, repo: string, jobId: number): Promise<void> {
    await this.request(token, `/repos/${repo}/actions/jobs/${jobId}/rerun`, { method: "POST", body: "{}" });
  }

  async generateJitConfig(target: Target, token: string, name: string, labels: string[]): Promise<string> {
    const base = target.kind === "org" ? `/orgs/${target.name}` : `/repos/${target.name}`;
    const mint = () =>
      this.request<{ encoded_jit_config: string }>(token, `${base}/actions/runners/generate-jitconfig`, {
        method: "POST",
        body: JSON.stringify({ name, runner_group_id: 1, labels, work_folder: "_work" }),
      });
    try {
      return (await mint()).encoded_jit_config;
    } catch (e) {
      // 409: a registration with this name exists, e.g. the orchestrator stopped after minting but before the
      // runner got its config. If that runner isn't busy it can never start: remove it and mint again.
      if (!(e instanceof GitHubError) || e.status !== 409) throw e;
      const list = await this.request<{ runners: { id: number; name: string; busy: boolean }[] }>(token, `${base}/actions/runners?name=${encodeURIComponent(name)}`);
      const stale = list.runners.find((r) => r.name === name && !r.busy);
      if (!stale) throw e;
      await this.request(token, `${base}/actions/runners/${stale.id}`, { method: "DELETE" });
      return (await mint()).encoded_jit_config;
    }
  }

  /** Validates that the token can manage self-hosted runners on the target. */
  async testToken(kind: Target["kind"], name: string, token: string, isApp = false): Promise<TokenCheck> {
    try {
      if (isApp) {
        await this.request(token, `${kind === "org" ? `/orgs/${name}` : `/repos/${name}`}/actions/runners?per_page=1`);
        return { ok: true, message: `OK: the GitHub App can manage runners on ${name}` };
      }
      const res = await this.fetchFn(`${this.api}/user`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "ghaar" },
      });
      if (!res.ok) return { ok: false, message: `token rejected (HTTP ${res.status})` };
      const user = (await res.json()) as { login: string };
      const scopes = res.headers.get("x-oauth-scopes") ?? "fine-grained";
      const base = kind === "org" ? `/orgs/${name}` : `/repos/${name}`;
      await this.request(token, `${base}/actions/runners?per_page=1`);
      return { ok: true, login: user.login, scopes, message: `OK: ${user.login} can manage runners on ${name}` };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }
}

export interface RunnerAsset {
  version: string;
  url: string;
}

export async function latestRunnerAsset(fetchFn: FetchFn, arch = "x64"): Promise<RunnerAsset> {
  const res = await fetchFn("https://api.github.com/repos/actions/runner/releases/latest", {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "ghaar" },
  });
  if (!res.ok) throw new Error(`failed to fetch runner release: HTTP ${res.status}`);
  const rel = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string }[] };
  const asset = rel.assets.find((a) => a.name.includes(`-linux-${arch}-`) && a.name.endsWith(".tar.gz"));
  if (!asset) throw new Error(`no linux-${arch} runner asset in ${rel.tag_name}`);
  return { version: rel.tag_name.replace(/^v/, ""), url: asset.browser_download_url };
}
