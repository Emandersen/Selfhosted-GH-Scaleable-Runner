import type { Metrics } from "./metrics.ts";
import type { TokenSource } from "./github-app.ts";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Alert } from "./alerts.ts";
import type { Config } from "./config.ts";
import { randomId } from "./crypto.ts";
import type { Store } from "./db.ts";
import type { Docker } from "./docker.ts";
import type { Exec, StreamHandle } from "./exec.ts";
import { latestRunnerAsset, type FetchFn, type GitHub } from "./github.ts";
import type { LogBus } from "./logs.ts";
import { buildRunArgs } from "./runner-spec.ts";
import { AUTOSCALE_LABEL, type JobStatus, type Profile, type Target } from "./types.ts";

export interface OrchestratorDeps {
  cfg: Config;
  store: Store;
  docker: Docker;
  gh: GitHub;
  logs: LogBus;
  exec: Exec;
  fetch: FetchFn;
  tokens: TokenSource;
  alert: (a: Alert) => Promise<unknown>;
  metrics?: Metrics;
  now?: () => number;
}

export interface RunnerState {
  name: string;
  kind: "standby" | "active";
  profileId: number;
  profileName: string;
  target: string | null;
  targetId: number | null;
  /** GitHub job this runner was dispatched for (lets the watcher retry it if the runner dies first). */
  jobId: number | null;
  jobName: string | null;
  result: string | null;
  startedAt: number;
  assignedAt: number | null;
  ready: boolean;
  fromCache: boolean;
  cacheRef: string;
  timedOut: boolean;
  cancelled: boolean;
  tail: string[];
  logHandle: StreamHandle | null;
  exited: Promise<void>;
}

const LOG_TAIL = 500;
const RUNNER_VERSION_FILE = ".ghaar-runner-version";
const RERUN_POLLS = 20;
const RUNNER_UPDATE_MS = 24 * 3600 * 1000;
/** Everything GHAAR may have started, including legacy (pre-rename) ghr-* names and labels. */
const HYGIENE_FILTERS = ["name=^ghaar-", "label=ghaar.parent", "name=^ghr-", "label=ghr.parent"];
const HOOKS = ["docker-tmp-wrapper.sh", "cleanup-tmp.sh", "runner-entrypoint.sh"];
const CACHE_DIRS = ["toolcache", "pkg/composer", "pkg/npm", "pkg/pip", "pkg/go"];

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
}

export function runnerLabels(profile: Profile, aliases: string[] = []): string[] {
  return [...new Set(["self-hosted", "linux", "x64", AUTOSCALE_LABEL, ...profile.labels, ...aliases])];
}

/** True when every label the job requests is offered by the profile. */
export function profileMatches(profile: Profile, jobLabels: string[], aliases: string[] = []): boolean {
  const offered = new Set(runnerLabels(profile, aliases).map((l) => l.toLowerCase()));
  return jobLabels.every((l) => offered.has(l.toLowerCase()));
}

export class Orchestrator {
  readonly runners = new Map<string, RunnerState>();
  draining = false;
  stopping = false;
  lastError: string | null = null;
  private commitLocks = new Set<string>();
  private jobLostHandlers = new Set<(jobId: number) => void>();
  private reconcileRunning: Promise<void> | null = null;
  private reconcileAgain = false;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private updateTimer: ReturnType<typeof setInterval> | null = null;
  private updateKick: ReturnType<typeof setTimeout> | null = null;
  /** In-flight runner dist swap; spawns wait for it. */
  private updating: Promise<void> | null = null;
  private now: () => number;

  constructor(private d: OrchestratorDeps) {
    this.now = d.now ?? Date.now;
  }

  // ---------- paths ----------
  get runnerDistDir(): string {
    return join(this.d.cfg.dataDir, ".cache", "actions-runner");
  }
  private localTmpRoot(name: string): string {
    return join(this.d.cfg.hostTmpDir, name);
  }
  private localRunnerDir(name: string): string {
    return join(this.d.cfg.dataDir, "runners", name);
  }
  private hostRunnerDir(name: string): string {
    return join(this.d.cfg.hostDataDir, "runners", name);
  }
  private jitPath(name: string): string {
    return join(this.localTmpRoot(name), "tmp", ".jit");
  }

  // ---------- lifecycle ----------
  async init(): Promise<void> {
    this.installHooks();
    for (const dir of CACHE_DIRS) mkdirSync(join(this.d.cfg.dataDir, ".cache", dir), { recursive: true });
    mkdirSync(this.d.cfg.hostTmpDir, { recursive: true });
    await this.startupHygiene();
    await this.ensureRunnerDist();
    await this.reconcile();
  }

  installHooks(): void {
    const dest = join(this.d.cfg.dataDir, "hooks");
    mkdirSync(dest, { recursive: true });
    for (const h of HOOKS) {
      copyFileSync(join(this.d.cfg.hooksSourceDir, h), join(dest, h));
      chmodSync(join(dest, h), 0o755);
    }
  }

  async startupHygiene(): Promise<void> {
    // Also reaps containers from installs that predate the GHAAR rename (ghr-* / ghr.parent).
    const names = new Set<string>();
    for (const filter of HYGIENE_FILTERS) for (const n of await this.d.docker.ps([filter])) names.add(n);
    await this.d.docker.rm([...names]);
    await this.wipeChildren(this.d.cfg.hostTmpDir, this.d.cfg.hostTmpDir, (n) => n.startsWith("ghaar-") || n.startsWith("ghr-"));
    const runners = join(this.d.cfg.dataDir, "runners");
    await this.wipeChildren(runners, join(this.d.cfg.hostDataDir, "runners"), () => true);
  }

  private async wipeChildren(localDir: string, hostDir: string, filter: (n: string) => boolean): Promise<void> {
    if (!existsSync(localDir)) return;
    for (const n of readdirSync(localDir).filter(filter)) await this.wipe(join(localDir, n), join(hostDir, n));
  }

  /** Removes a directory; falls back to a root container when job files are root-owned. */
  async wipe(localPath: string, hostPath: string): Promise<void> {
    try {
      rmSync(localPath, { recursive: true, force: true });
    } catch {
      await this.d.exec.run([
        this.d.cfg.dockerBin,
        "run",
        "--rm",
        "-v",
        `${hostPath}:/wipe`,
        this.d.cfg.wipeImage,
        "sh",
        "-c",
        "rm -rf /wipe/* /wipe/.[!.]* /wipe/..?*",
      ]);
      try {
        rmSync(localPath, { recursive: true, force: true });
      } catch (e) {
        this.recordError(`could not remove ${localPath}: ${(e as Error).message}`);
      }
    }
  }

  async ensureRunnerDist(): Promise<void> {
    if (existsSync(join(this.runnerDistDir, "run.sh"))) return;
    await this.installRunner(await latestRunnerAsset(this.d.fetch));
  }

  /** Installed actions-runner version, or null for installs that predate version tracking. */
  runnerVersion(): string | null {
    const f = join(this.runnerDistDir, RUNNER_VERSION_FILE);
    return existsSync(f) ? readFileSync(f, "utf8").trim() : null;
  }

  /**
   * Keeps the runner current (GitHub rejects runners that fall too far behind). Downloads next to the live
   * dist and swaps directories; spawns wait for the swap so a copy never sees a half-installed runner.
   */
  async updateRunner(): Promise<string | null> {
    const asset = await latestRunnerAsset(this.d.fetch);
    if (asset.version === this.runnerVersion()) return null;
    this.updating = this.installRunner(asset);
    try {
      await this.updating;
    } finally {
      this.updating = null;
    }
    return asset.version;
  }

  private async installRunner(asset: { version: string; url: string }): Promise<void> {
    const dir = this.runnerDistDir;
    const next = `${dir}.new`;
    this.d.logs.publish("orchestrator", `[ghaar] downloading actions runner ${asset.version}`);
    const res = await this.d.fetch(asset.url);
    if (!res.ok) throw new Error(`runner download failed: HTTP ${res.status}`);
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next, { recursive: true });
    const tarball = join(this.d.cfg.dataDir, ".cache", "actions-runner.tar.gz");
    await Bun.write(tarball, res);
    const r = await this.d.exec.run(["tar", "-xzf", tarball, "-C", next]);
    rmSync(tarball, { force: true });
    if (r.code !== 0) throw new Error(`runner extract failed: ${r.stderr}`);
    writeFileSync(join(next, RUNNER_VERSION_FILE), asset.version);
    rmSync(`${dir}.old`, { recursive: true, force: true });
    if (existsSync(dir)) renameSync(dir, `${dir}.old`);
    renameSync(next, dir);
    rmSync(`${dir}.old`, { recursive: true, force: true });
  }

  // ---------- scheduled pre-pull (#35) ----------
  /** UTC day of the last scheduled pre-pull; set on the first check so a restart doesn't pull again. */
  private prepulledDay: string | null = null;
  private prepulling: Promise<string[]> | null = null;

  /** Pulls every profile's base image once (shared images once), so the first job of the day doesn't wait. */
  prepull(): Promise<string[]> {
    this.prepulling ??= (async () => {
      const images = [...new Set(this.d.store.listProfiles().map((p) => p.image || this.d.cfg.defaultImage))];
      const pulled: string[] = [];
      for (const image of images) {
        try {
          await this.d.docker.pull(image);
          pulled.push(image);
          this.d.logs.publish("orchestrator", `[ghaar] pre-pulled ${image}`);
        } catch (e) {
          this.recordError(`pre-pull of ${image} failed: ${(e as Error).message}`);
        }
      }
      return pulled;
    })().finally(() => {
      this.prepulling = null;
    });
    return this.prepulling;
  }

  /** Runs the pre-pull once a day after PREPULL_AT (UTC HH:MM); blank disables it. */
  async maybePrepull(): Promise<void> {
    const at = /^(\d\d):(\d\d)$/.exec(this.d.store.getSettings().prepullAt);
    if (!at) return;
    const now = new Date(this.now());
    const day = now.toISOString().slice(0, 10);
    const due = now.getUTCHours() * 60 + now.getUTCMinutes() >= Number(at[1]) * 60 + Number(at[2]);
    if (this.prepulledDay === null) this.prepulledDay = due ? day : "";
    if (!due || this.prepulledDay === day) return;
    this.prepulledDay = day;
    await this.prepull();
  }

  start(intervalMs = 15_000, updateMs = RUNNER_UPDATE_MS): void {
    this.watchdogTimer = setInterval(() => void this.checkWatchdog().then(() => this.maybePrepull()), intervalMs);
    const update = () => void this.updateRunner().catch((e: Error) => this.d.logs.publish("orchestrator", `[ghaar] error: runner update failed: ${e.message}`));
    this.updateTimer = setInterval(update, updateMs);
    // First check soon after boot (covers installs that predate version tracking), then daily.
    this.updateKick = setTimeout(update, Math.min(updateMs, 60_000));
  }

  stop(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.updateTimer) clearInterval(this.updateTimer);
    if (this.updateKick) clearTimeout(this.updateKick);
    this.watchdogTimer = this.updateTimer = this.updateKick = null;
  }

  // ---------- capacity ----------
  counts(): { active: number; standby: number; total: number; max: number } {
    let active = 0;
    for (const r of this.runners.values()) if (r.kind === "active") active++;
    return {
      active,
      standby: this.runners.size - active,
      total: this.runners.size,
      max: this.d.store.getSettings().globalMaxRunners,
    };
  }

  desiredStandby(profile: Profile): number {
    const warm = this.d.store
      .listTargets()
      .filter((t) => t.enabled && t.profileId === profile.id)
      .reduce((n, t) => n + t.minWarm, 0);
    return profile.minStandby + warm;
  }

  private standbyCount(profileId: number): number {
    let n = 0;
    for (const r of this.runners.values()) if (r.kind === "standby" && r.profileId === profileId) n++;
    return n;
  }

  /** Tops up warm standby pools; serialised so concurrent callers never overshoot. */
  reconcile(): Promise<void> {
    if (this.reconcileRunning) {
      this.reconcileAgain = true;
      return this.reconcileRunning;
    }
    let finished = false;
    const run = (async () => {
      try {
        do {
          this.reconcileAgain = false;
          if (this.draining || this.stopping) break;
          for (const profile of this.d.store.listProfiles()) {
            const want = this.desiredStandby(profile);
            while (this.standbyCount(profile.id) < want && this.counts().total < this.counts().max) {
              try {
                await this.spawn(profile, "standby");
              } catch (e) {
                this.recordError(`standby spawn failed for ${profile.name}: ${(e as Error).message}`);
                break;
              }
            }
          }
        } while (this.reconcileAgain);
      } finally {
        // Cleared synchronously with the last reconcileAgain check so no request is lost.
        finished = true;
        this.reconcileRunning = null;
      }
    })();
    if (!finished) this.reconcileRunning = run;
    return run;
  }

  private recordError(msg: string): void {
    this.lastError = msg;
    this.d.logs.publish("orchestrator", `[ghaar] error: ${msg}`);
  }

  // ---------- caching ----------
  cacheRef(profile: Profile): string {
    return `ghaar-cache/${slug(profile.name)}:latest`;
  }

  async cacheValid(ref: string): Promise<boolean> {
    const ttlDays = this.d.store.getSettings().cacheTtlDays;
    if (ttlDays <= 0) return false;
    const created = await this.d.docker.imageCreated(ref);
    return created !== null && this.now() - created < ttlDays * 86_400_000;
  }

  async resolveImage(profile: Profile): Promise<{ image: string; fromCache: boolean }> {
    const base = profile.image || this.d.cfg.defaultImage;
    const ref = this.cacheRef(profile);
    if (profile.autoCommitCache && (await this.cacheValid(ref))) return { image: ref, fromCache: true };
    return { image: base, fromCache: false };
  }

  // ---------- spawning ----------
  async spawn(profile: Profile, kind: "standby" | "active", assign?: { target: Target; jit: string; name: string; jobId?: number }): Promise<RunnerState> {
    const name = assign?.name ?? `ghaar-${randomId()}`;
    const r: RunnerState = {
      name,
      kind,
      profileId: profile.id,
      profileName: profile.name,
      target: assign?.target.name ?? null,
      targetId: assign?.target.id ?? null,
      jobId: assign?.jobId ?? null,
      jobName: null,
      result: null,
      startedAt: this.now(),
      assignedAt: assign ? this.now() : null,
      ready: false,
      fromCache: false,
      cacheRef: this.cacheRef(profile),
      timedOut: false,
      cancelled: false,
      tail: [],
      logHandle: null,
      exited: Promise.resolve(),
    };
    this.runners.set(name, r);
    try {
      const tmp = join(this.localTmpRoot(name), "tmp");
      mkdirSync(tmp, { recursive: true });
      chmodSync(tmp, 0o1777);
      // fs.chmod drops the sticky bit under Bun; chmod(1) keeps it.
      await this.d.exec.run(["chmod", "1777", tmp]);
      const runnerDir = this.localRunnerDir(name);
      mkdirSync(runnerDir, { recursive: true });
      await this.updating;
      const cp = await this.d.exec.run(["cp", "-a", "--reflink=auto", `${this.runnerDistDir}/.`, runnerDir]);
      if (cp.code !== 0) throw new Error(`copying actions-runner failed: ${cp.stderr}`);
      if (assign) this.writeJit(name, assign.jit);
      const { image, fromCache } = await this.resolveImage(profile);
      r.fromCache = fromCache;
      await this.d.docker.run(
        buildRunArgs({
          name,
          kind,
          profileId: profile.id,
          image,
          entrypoint: profile.entrypoint,
          extraFlags: profile.extraFlags,
          limits: profile.limits,
          isolated: profile.isolated,
          hostTmp: join(this.d.cfg.hostTmpDir, name, "tmp"),
          hostRunnerDir: this.hostRunnerDir(name),
          hostDataDir: this.d.cfg.hostDataDir,
        }),
      );
    } catch (e) {
      this.runners.delete(name);
      await this.d.docker.rm([name]);
      await this.cleanupDirs(name);
      throw e;
    }
    r.ready = true;
    this.d.logs.publish(name, `[ghaar] ${kind} runner started (${profile.name}${r.fromCache ? ", cached image" : ""})`);
    r.logHandle = this.d.docker.logs(name, (line) => this.onLog(r, line));
    r.exited = this.d.docker.wait(name).then((code) => this.handleExit(r, code));
    // Drain / kill-all may have run while this container was still being created.
    if (r.cancelled || (r.kind === "standby" && (this.draining || this.stopping))) await this.d.docker.rm([name]);
    return r;
  }

  writeJit(name: string, jit: string): void {
    const file = this.jitPath(name);
    const tmpFile = `${file}.part`;
    writeFileSync(tmpFile, jit, { mode: 0o600 });
    chmodSync(tmpFile, 0o600);
    renameSync(tmpFile, file);
  }

  onLog(r: RunnerState, line: string): void {
    this.d.logs.publish(r.name, line);
    r.tail.push(line);
    if (r.tail.length > LOG_TAIL) r.tail.shift();
    const job = /Running job: (.+)$/.exec(line);
    if (job) {
      r.jobName = job[1]!.trim();
      this.d.logs.publish(r.name, `[ghaar] ▶ job ${r.jobName} on ${r.target}`);
    }
    const done = /completed with result: (\w+)/.exec(line);
    if (done) r.result = done[1]!;
  }

  activeForTarget(targetId: number): number {
    let n = 0;
    for (const r of this.runners.values()) if (r.kind === "active" && r.targetId === targetId) n++;
    return n;
  }

  /** Hands a queued job to a warm standby runner, or spawns a fresh one. */
  async dispatch(target: Target, jobId?: number, profileId = target.profileId, createdAt?: number): Promise<boolean> {
    if (this.draining || this.stopping) return false;
    const token = await this.d.tokens.get(target.credentialId);
    const profile = this.d.store.getProfile(profileId);
    if (this.draining || this.stopping || !profile || !token) return false;
    if (this.activeForTarget(target.id) >= target.maxConcurrency) return false;
    const standby = [...this.runners.values()].find((r) => r.kind === "standby" && r.ready && r.profileId === profile.id);
    if (!standby && this.counts().total >= this.counts().max) return false;
    const claim = (r: RunnerState) => {
      r.kind = "active";
      r.target = target.name;
      r.targetId = target.id;
      r.assignedAt = this.now();
      r.jobId = jobId ?? null;
    };
    const name = standby?.name ?? `ghaar-${randomId()}`;
    if (standby) claim(standby);
    let jit: string;
    try {
      jit = await this.d.gh.generateJitConfig(target, token, name, runnerLabels(profile, target.labelAliases));
    } catch (e) {
      if (standby) {
        standby.kind = "standby";
        standby.target = standby.targetId = standby.assignedAt = standby.jobId = null;
      }
      throw e;
    }
    if (standby) {
      this.writeJit(name, jit);
      this.d.logs.publish(name, `[ghaar] standby assigned to ${target.name}`);
    } else {
      await this.spawn(profile, "active", { target, jit, name, jobId });
    }
    this.d.metrics?.dispatched(createdAt, !!standby);
    void this.reconcile();
    return true;
  }

  async manualSpawn(profileId: number): Promise<RunnerState> {
    const profile = this.d.store.getProfile(profileId);
    if (!profile) throw new Error("profile not found");
    if (this.counts().total >= this.counts().max) throw new Error("global runner limit reached");
    return this.spawn(profile, "standby");
  }

  // ---------- exit / reaping ----------
  async handleExit(r: RunnerState, code: number): Promise<void> {
    r.logHandle?.kill();
    // Ask before removal: only a live container can tell whether the kernel OOM-killed it.
    const oom = r.kind === "active" && !!r.jobName && !r.result && (await this.d.docker.oomKilled(r.name));
    await this.d.docker.reapSiblings(r.name);
    const profile = this.d.store.getProfile(r.profileId);
    if (code === 0 && r.result === "Succeeded" && r.kind === "active" && !r.timedOut && !r.cancelled && !r.fromCache && profile?.autoCommitCache) {
      await this.commitCache(r);
    }
    await this.d.docker.rm([r.name]);
    await this.cleanupDirs(r.name);
    this.runners.delete(r.name);
    if (r.kind === "active" && r.target) {
      const status = this.jobStatus(r, code, oom);
      const finishedAt = this.now();
      const job = this.d.store.addJob({
        target: r.target,
        jobName: r.jobName ?? "(unknown)",
        profile: r.profileName,
        runner: r.name,
        startedAt: r.assignedAt!,
        finishedAt,
        durationSec: Math.round((finishedAt - r.assignedAt!) / 1000),
        status,
        exitCode: code,
        log: r.tail.join("\n"),
      });
      this.d.metrics?.jobDuration.observe(job.durationSec);
      this.d.logs.publish(r.name, `[ghaar] ${status === "succeeded" ? "✔ succeeded" : `✖ ${status}`}: ${job.jobName}`);
      if (!r.jobName && r.jobId !== null && !r.cancelled) for (const fn of this.jobLostHandlers) fn(r.jobId);
      if (status === "infra") {
        await this.d.alert({ title: `Job hit an infrastructure failure: ${job.jobName}`, message: `${r.target} · ${r.name} · ${oom ? "OOM-killed" : `exit ${code}`} — re-running` });
        void this.rerunAfterInfraFailure(r);
      }
      if (status === "failed" || status === "timeout") {
        await this.d.alert({ title: `Job ${status}: ${job.jobName}`, message: `${r.target} · ${r.name} · ${job.durationSec}s (exit ${code})` });
      }
    }
    void this.reconcile();
  }

  /** Seconds between "is the lost job marked failed yet?" checks (GitHub needs a few minutes to notice). */
  rerunDelayMs = 30_000;

  /**
   * Re-runs the job a runner was executing when it died of an infrastructure failure, once. GitHub only allows a
   * re-run after it has marked the job completed, so this polls (bounded) until then.
   */
  async rerunAfterInfraFailure(r: RunnerState): Promise<void> {
    const target = this.d.store.listTargets().find((t) => t.id === r.targetId);
    try {
      const token = target && (await this.d.tokens.get(target.credentialId));
      if (!target || !token) return;
      for (let i = 0; i < RERUN_POLLS; i++) {
        const job = await this.d.gh.findJobByRunner(token, target, r.name);
        if (job?.status === "completed") {
          await this.d.gh.rerunJob(token, job.repo, job.id);
          this.d.logs.publish("orchestrator", `[ghaar] re-ran ${job.repo} job ${job.id} after an infrastructure failure on ${r.name}`);
          return;
        }
        await new Promise((res) => setTimeout(res, this.rerunDelayMs));
      }
      this.d.logs.publish("orchestrator", `[ghaar] error: gave up re-running the job of ${r.name} (not completed on GitHub)`);
    } catch (e) {
      this.d.logs.publish("orchestrator", `[ghaar] error: re-run after infrastructure failure failed: ${(e as Error).message}`);
    }
  }  /** Called with the GitHub job id when a dispatched runner exits without ever running its job. */
  onJobLost(fn: (jobId: number) => void): void {
    this.jobLostHandlers.add(fn);
  }

  jobStatus(r: RunnerState, code: number, oom = false): JobStatus {
    if (r.timedOut) return "timeout";
    if (r.cancelled) return "cancelled";
    if (r.result) return r.result === "Succeeded" ? "succeeded" : r.result === "Canceled" ? "cancelled" : "failed";
    // Died mid-job without the runner reporting a result: OOM kill, signal (128+n) or a lost container.
    if (r.jobName && (oom || code >= 128 || code < 0)) return "infra";
    // A runner that never picked up its job (crashed at boot, bad image) is a failure even on exit 0.
    return code === 0 && r.jobName ? "succeeded" : "failed";
  }

  private async commitCache(r: RunnerState): Promise<void> {
    if (this.commitLocks.has(r.cacheRef)) return;
    this.commitLocks.add(r.cacheRef);
    try {
      if (await this.cacheValid(r.cacheRef)) return;
      await this.d.docker.commit(r.name, r.cacheRef);
      this.d.logs.publish(r.name, `[ghaar] cached image saved as ${r.cacheRef}`);
    } catch (e) {
      this.recordError(`cache commit failed: ${(e as Error).message}`);
    } finally {
      this.commitLocks.delete(r.cacheRef);
    }
  }

  private async cleanupDirs(name: string): Promise<void> {
    await this.wipe(this.localTmpRoot(name), join(this.d.cfg.hostTmpDir, name));
    await this.wipe(this.localRunnerDir(name), this.hostRunnerDir(name));
  }

  async checkWatchdog(): Promise<void> {
    const kills: string[] = [];
    for (const r of this.runners.values()) {
      if (r.kind !== "active" || r.assignedAt === null || r.timedOut) continue;
      const limit = (this.d.store.getProfile(r.profileId)?.maxJobMinutes ?? this.d.cfg.maxJobMinutes) * 60_000;
      if (this.now() - r.assignedAt > limit) {
        r.timedOut = true;
        kills.push(r.name);
        this.d.logs.publish(r.name, `[ghaar] ✖ MAX_JOB_MINUTES exceeded, killing runner`);
      }
    }
    await this.d.docker.rm(kills);
  }

  // ---------- operator actions ----------
  async drain(): Promise<void> {
    this.draining = true;
    const idle = [...this.runners.values()].filter((r) => r.kind === "standby").map((r) => r.name);
    await this.d.docker.rm(idle);
  }

  resume(): void {
    this.draining = false;
    void this.reconcile();
  }

  async killAll(): Promise<void> {
    const all = [...this.runners.values()];
    for (const r of all) r.cancelled = true;
    await this.d.docker.rm(all.map((r) => r.name));
    await Promise.all(all.map((r) => r.exited));
    await this.startupHygiene();
  }

  /** Graceful: drain, wait for active jobs. Pass force=true to kill everything. */
  async shutdown(force = false): Promise<void> {
    this.stopping = true;
    this.stop();
    if (force) return this.killAll();
    await this.drain();
    await Promise.all([...this.runners.values()].map((r) => r.exited));
  }

  status() {
    return {
      draining: this.draining,
      stopping: this.stopping,
      lastError: this.lastError,
      capacity: this.counts(),
      runners: [...this.runners.values()].map((r) => ({
        name: r.name,
        kind: r.kind,
        profile: r.profileName,
        target: r.target,
        jobName: r.jobName,
        startedAt: r.startedAt,
        assignedAt: r.assignedAt,
        ready: r.ready,
        fromCache: r.fromCache,
      })),
    };
  }
}
