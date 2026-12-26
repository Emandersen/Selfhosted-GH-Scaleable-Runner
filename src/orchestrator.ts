import type { Metrics } from "./metrics.ts";
import type { TokenSource } from "./github-app.ts";
import type { Alert } from "./alerts.ts";
import type { Config } from "./config.ts";
import { randomId } from "./crypto.ts";
import type { Store } from "./db.ts";
import type { Docker } from "./docker.ts";
import type { Exec } from "./exec.ts";
import { GitHubError, type FetchFn, type GitHub } from "./github.ts";
import { CommitRefused, LocalHost, type LineStream, type RunnerHost, type Adoptable } from "./host.ts";
import { schedule, type NodeView, type PlacementRequest } from "./scheduler.ts";
import { splitSized, sizedLimits, type SizeCaps } from "./runner-spec.ts";
import { gpuLabels } from "./gpu.ts";
import { parseSize } from "./shared.ts";
import { cpus, totalmem } from "node:os";
import { estimate, parseStats, type Estimate } from "./estimate.ts";
import type { StartPhases } from "./types.ts";
import type { DebugSessions } from "./debug.ts";
import type { EgressAudit, Owner } from "./egress.ts";
import { CACHE_HOST } from "./cache-server.ts";
import type { LogBus } from "./logs.ts";
import { AUTOSCALE_LABEL, type JobCleanup, type JobStatus, type Profile, type ResourceLimits, type Target } from "./types.ts";
import { PREWARM_LABEL } from "./prewarm.ts";

export interface OrchestratorDeps {
  /** No node has room for a job: may start capacity (a Proxmox VM, #91); returns a waiting reason or null. */
  onNoRoom?: (cpu: number, memMb: number) => string | null;
  /** CPU cores and memory (MB) of the controller, for resource-aware placement (#92). */
  hostResources?: () => { cpu: number; memMb: number };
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
  /** Debug mode (#20): keeps failed containers when a profile opts in. */
  debug?: DebugSessions;
  /** Egress audit (#61): resolver addresses for audited runners. */
  egress?: EgressAudit;
  now?: () => number;
}

/** A host that runners can be placed on, with its capacity and the labels its runners advertise. */
export interface PlacedHost {
  host: RunnerHost;
  /** Most runners (active + standby) this host takes. */
  max: number;
  /** Labels beyond the profile's: arch plus node labels. */
  labels: string[];
  /** Offline hosts take nothing new; their runners are lost. */
  online: boolean;
  /** Opt-in warm standby on a remote node: profile name → count (#17). Remote nodes default to none. */
  standby?: Record<string, number>;
  /** Machine size, when known (sized jobs only go where they fit, #53). */
  cpus?: number;
  memBytes?: number;
}

export interface RunnerState {
  name: string;
  kind: "standby" | "active";
  /** Host id ("local" or a node name). */
  node: string;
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
  /** Its node went offline: nothing on that host can be asked any more. */
  lost: boolean;
  /** Spawned straight for a job (no warm standby): its start latency is a cold start (#17). */
  cold: boolean;
  /** Peak usage sampled during the job, and the estimate it was started with (#92). */
  peak?: { cpu: number; memMb: number };
  request?: Estimate;
  /** Start-latency timestamps (#86). */
  marks?: { queued?: number; dispatched: number; container?: number; listening?: number; running?: number };
  /** Secret in this runner's LAN cache URL (#21). */
  cacheToken?: string;
  /** Credential files that stopped its cache commit (#62). */
  commitRefused?: string[];
  tail: string[];
  logHandle: LineStream | null;
  exited: Promise<void>;
  /** Settles once the container start finished or failed; until then `exited` is only a placeholder. */
  up?: Promise<void>;
}

const LOG_TAIL = 500;
/** Runners of one profile dying before their first job, in a row, before spawning for it pauses. */
const BOOT_FAILURE_LIMIT = 3;
/** Estimated requests may add up to this multiple of the controller's cores/memory (#92). */
const OVERCOMMIT = 1.5;
/** Phase durations in seconds from the runner's timestamps; a missing end leaves that phase null. */
export function startPhases(m: NonNullable<RunnerState["marks"]>): StartPhases {
  const s = (a: number | undefined, b: number | undefined) => (a !== undefined && b !== undefined ? Math.max(0, Math.round((b - a) / 1000)) : null);
  return { queue: s(m.queued, m.dispatched), container: s(m.dispatched, m.container), boot: s(m.container, m.listening), assign: s(m.listening, m.running) };
}
const defaultHostResources = () => ({ cpu: cpus().length, memMb: totalmem() / 1048576 });
/** × rerunDelayMs: GitHub can take 10+ minutes to fail a job whose runner vanished (seen live, #70). */
const RERUN_POLLS = 60;
/** A "why waiting" entry older than this is stale (the job was taken elsewhere or cancelled). */
const WAITING_TTL_MS = 5 * 60 * 1000;
const COLD_START_SAMPLES = 20;
const RUNNER_UPDATE_MS = 24 * 3600 * 1000;

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
}

/** Labels a runner advertises: the basics, its host's labels (arch, node labels), the profile's, the target's aliases. */
export function runnerLabels(profile: Profile, aliases: string[] = [], hostLabels: string[] = ["x64"]): string[] {
  return [...new Set(["self-hosted", "linux", ...hostLabels, AUTOSCALE_LABEL, ...profile.labels, ...aliases])];
}

/** True when every label the job requests is offered by the profile on at least one of the given hosts. */
export function profileMatches(profile: Profile, jobLabels: string[], aliases: string[] = [], hostLabelSets: string[][] = [["x64"]]): boolean {
  return hostLabelSets.some((hl) => {
    const offered = new Set(runnerLabels(profile, aliases, hl).map((l) => l.toLowerCase()));
    return jobLabels.every((l) => offered.has(l.toLowerCase()));
  });
}

export class Orchestrator {
  readonly runners = new Map<string, RunnerState>();
  draining = false;
  stopping = false;
  lastError: string | null = null;
  /** Runners per profile that died before ever running a job, in a row (crash-loop breaker). */
  private bootFailures = new Map<number, number>();
  /** Profiles whose runners crash-loop: no spawning until the profile is saved or resumed. */
  readonly crashPaused = new Set<number>();
  /** When a runner last started from each cache image (#87). */
  readonly cacheUsedAt = new Map<string, number>();
  /** The controller's own machine. */
  readonly local: LocalHost;
  /** Remote nodes (#15), by name. Set by the node registry. */
  private remotes = new Map<string, PlacedHost>();
  private jobLostHandlers = new Set<(jobId: number) => void>();
  private workflowHandlers = new Set<(targetId: number, texts: string[]) => void>();
  private jobReleasedHandlers = new Set<(jobId: number) => void>();
  private reconcileRunning: Promise<void> | null = null;
  private reconcileAgain = false;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private updateTimer: ReturnType<typeof setInterval> | null = null;
  private updateKick: ReturnType<typeof setTimeout> | null = null;
  private now: () => number;

  constructor(private d: OrchestratorDeps) {
    this.now = d.now ?? Date.now;
    this.local = new LocalHost({
      cfg: d.cfg,
      docker: d.docker,
      exec: d.exec,
      fetch: d.fetch,
      log: (l) => d.logs.publish("orchestrator", l),
      error: (m) => this.recordError(m),
      now: this.now,
    });
  }

  // ---------- hosts (#15) ----------
  /** Every host, local first. */
  /** The disk guard stopped new runners on the controller (#60). */
  private diskPaused = false;

  setDiskPaused(paused: boolean): void {
    this.diskPaused = paused;
    if (!paused) void this.reconcile();
  }

  /** Images live runners run from or will commit to: the disk guard never prunes these (#60). */
  inUseImages(): Set<string> {
    return new Set([...this.runners.values()].map((r) => r.cacheRef));
  }

  hosts(): PlacedHost[] {
    return [{ host: this.local, max: this.d.store.getSettings().globalMaxRunners, labels: [this.local.arch, ...gpuLabels(this.local.gpus)], online: !this.diskPaused, cpus: cpus().length, memBytes: totalmem() }, ...this.remotes.values()];
  }

  /** Adds or updates a remote host. */
  setRemote(p: PlacedHost): void {
    this.remotes.set(p.host.id, p);
    void this.reconcile();
  }

  /** A node went away: its runners are lost (their jobs count as infrastructure failures). */
  nodeLost(id: string): void {
    const p = this.remotes.get(id);
    if (!p) return;
    p.online = false;
    const lost = [...this.runners.values()].filter((r) => r.node === id);
    for (const r of lost) r.lost = true;
    if (lost.length) {
      this.recordError(`node ${id} went offline with ${lost.length} runner(s); marking them lost`);
      void this.d.alert({ title: `Node offline: ${id}`, message: `${lost.length} runner(s) lost: ${lost.map((r) => r.jobName ?? r.name).join(", ")}` });
    }
  }

  removeRemote(id: string): void {
    this.nodeLost(id);
    this.remotes.delete(id);
  }

  hostById(id: string): PlacedHost | undefined {
    return this.hosts().find((p) => p.host.id === id);
  }

  /** Label sets of the hosts that are online, for label matching. */
  hostLabelSets(): string[][] {
    return this.hosts()
      .filter((p) => p.online)
      .map((p) => p.labels);
  }

  private countOn(id: string): number {
    let n = 0;
    for (const r of this.runners.values()) if (r.node === id) n++;
    return n;
  }

  /** Round-robin cursor so equal nodes share new runners evenly (#16). */
  private placeCursor = 0;
  /** Jobs the scheduler could not place, with the reason ("why is my job waiting", #16). */
  readonly waiting = new Map<number, { target: string; reason: string; at: number }>();

  private placementRequest(profile: Profile, target: Target, jobLabels: string[] | undefined, limits?: ResourceLimits): PlacementRequest {
    return {
      fits: (labels) => !jobLabels || profileMatches(profile, jobLabels, target.labelAliases, [labels]),
      requiredNodeLabels: profile.nodeLabels,
      prefer: target.preferNodes,
      avoid: target.avoidNodes,
      ...(limits ? { need: { cpus: Number(limits.cpus ?? 0), memBytes: parseSize(limits.memory ?? "") ?? 0 } } : {}),
    };
  }

  /** Most a sized job may ask for on a profile: its caps, never more than this machine (#53). */
  sizeCaps(profile: Profile): SizeCaps {
    const hostGb = Math.floor(totalmem() / 1024 ** 3);
    return { cpus: Math.min(profile.sizeCaps.cpus ?? Infinity, cpus().length), memoryGb: Math.min(profile.sizeCaps.memoryGb ?? Infinity, hostGb) };
  }

  private nodeViews(): NodeView[] {
    return this.hosts().map((p) => ({ id: p.host.id, labels: p.labels, online: p.online, used: this.countOn(p.host.id), max: p.max, cpus: p.cpus, memBytes: p.memBytes }));
  }

  /** Where a new runner goes (capability filter, affinity, free capacity, round-robin; see scheduler.ts), or why not. */
  placeFor(profile: Profile, target: Target, jobLabels: string[] | undefined, limits?: ResourceLimits): PlacedHost | { reason: string } {
    const p = schedule(this.nodeViews(), this.placementRequest(profile, target, jobLabels, limits), this.placeCursor++);
    return p.node ? this.hostById(p.node.id)! : { reason: p.reason };
  }

  // ---------- local host passthroughs ----------
  get runnerDistDir(): string {
    return this.local.runnerDistDir;
  }

  async init(): Promise<void> {
    // Runners still running from before a restart keep their jobs (#83).
    for (const a of await this.local.init()) this.adopt(a);
    await this.reconcile();
  }

  private adopt(a: Adoptable): void {
    const profile = this.d.store.getProfile(a.profileId);
    const target = a.assignment ? this.d.store.getTarget(a.assignment.targetId) : null;
    if (!profile) {
      void this.local.rm([a.name]).then(() => this.local.cleanup(a.name));
      return;
    }
    const r: RunnerState = {
      name: a.name,
      kind: target ? "active" : "standby",
      node: "local",
      profileId: profile.id,
      profileName: profile.name,
      target: target?.name ?? null,
      targetId: target?.id ?? null,
      jobId: a.assignment?.jobId ?? null,
      jobName: null,
      result: null,
      startedAt: this.now(),
      assignedAt: target ? a.assignment!.assignedAt : null,
      ready: true,
      fromCache: false,
      cacheRef: this.cacheRef(profile),
      timedOut: false,
      cancelled: false,
      lost: false,
      cold: false,
      tail: [],
      logHandle: null,
      exited: Promise.resolve(),
    };
    this.runners.set(a.name, r);
    // Full log from the start: "Running job" / result lines are parsed again, so the job is recorded correctly.
    r.logHandle = this.local.logs(a.name, (line) => this.onLog(r, line));
    r.exited = this.local.wait(a.name).then((code) => this.handleExit(r, code));
    this.d.logs.publish(a.name, `[ghaar] adopted after an orchestrator restart (${target ? `job for ${target.name}` : "standby"})`);
  }

  startupHygiene(): Promise<void> {
    return this.local.hygiene();
  }

  wipe(localPath: string, hostPath: string): Promise<void> {
    return this.local.wipe(localPath, hostPath);
  }

  ensureRunnerDist(): Promise<void> {
    return this.local.ensureRunnerDist();
  }

  runnerVersion(): string | null {
    return this.local.runnerVersion();
  }

  updateRunner(): Promise<string | null> {
    return this.local.updateRunner();
  }

  // ---------- scheduled pre-pull (#35) ----------
  /** UTC day of the last scheduled pre-pull; set on the first check so a restart doesn't pull again. */
  private prepulledDay: string | null = null;
  private prepulling: Promise<string[]> | null = null;

  /** Pulls every profile's base image once (shared images once) on every online host. */
  prepull(): Promise<string[]> {
    this.prepulling ??= (async () => {
      const images = [...new Set(this.d.store.listProfiles().map((p) => p.image || this.d.cfg.defaultImage))];
      const pulled: string[] = [];
      for (const { host } of this.hosts().filter((p) => p.online)) {
        for (const image of images) {
          const where = host.id === "local" ? "" : ` on ${host.id}`;
          try {
            await host.pull(image);
            pulled.push(image);
            this.d.logs.publish("orchestrator", `[ghaar] pre-pulled ${image}${where}`);
          } catch (e) {
            this.recordError(`pre-pull of ${image}${where} failed: ${(e as Error).message}`);
          }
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
  /** Runner counts; `max` sums the online hosts' capacity. */
  counts(): { active: number; standby: number; total: number; max: number } {
    let active = 0;
    for (const r of this.runners.values()) if (r.kind === "active") active++;
    return {
      active,
      standby: this.runners.size - active,
      total: this.runners.size,
      max: this.hosts()
        .filter((p) => p.online)
        .reduce((n, p) => n + p.max, 0),
    };
  }

  desiredStandby(profile: Profile): number {
    const warm = this.d.store
      .listTargets()
      .filter((t) => t.enabled && t.profileId === profile.id)
      .reduce((n, t) => n + t.minWarm, 0);
    return profile.minStandby + warm;
  }

  private standbys(profileId: number, node: string): RunnerState[] {
    return [...this.runners.values()].filter((r) => r.kind === "standby" && r.profileId === profileId && r.node === node && !r.cancelled && !r.lost);
  }

  /**
   * Standby a host should keep for a profile: the controller uses the profile + targets' minimums; a remote node only
   * what it opted into for that profile (#17), and only if it carries the profile's required node labels (#16).
   */
  standbyWanted(profile: Profile, p: PlacedHost): number {
    if (p.host.id === "local") return this.desiredStandby(profile);
    if (!p.online) return 0;
    const have = new Set(p.labels.map((l) => l.toLowerCase()));
    if (!profile.nodeLabels.every((l) => have.has(l.toLowerCase()))) return 0;
    return p.standby?.[profile.name] ?? 0;
  }

  /** Warm pools on the controller right now, per profile: wanted vs ready (SLO hint, #55). */
  pools(): { profile: string; wanted: number; ready: number }[] {
    return this.d.store.listProfiles().map((p) => ({ profile: p.name, wanted: this.desiredStandby(p), ready: this.standbys(p.id, "local").filter((r) => r.ready).length }));
  }

  /** Every slot on every online host is taken (SLO hint, #55). */
  saturated(): boolean {
    const c = this.counts();
    return c.active + c.standby >= c.max;
  }

  /** Last cold-start latencies (ms, spawn → job running) per host, newest last (#17). */
  private coldStarts = new Map<string, number[]>();

  private recordColdStart(node: string, ms: number): void {
    const xs = [...(this.coldStarts.get(node) ?? []), ms].slice(-COLD_START_SAMPLES);
    this.coldStarts.set(node, xs);
  }

  /** Median cold-start latency in seconds on a host, or null before the first one. */
  coldStartSec(node: string): number | null {
    const xs = [...(this.coldStarts.get(node) ?? [])].sort((a, b) => a - b);
    return xs.length ? Math.round(xs[Math.floor(xs.length / 2)]! / 1000) : null;
  }

  /**
   * Keeps each host's warm standby pools at standbyWanted (topping up, and trimming idle extras when a node's setting
   * drops); serialised so concurrent callers never overshoot. Remote nodes keep none unless opted in (#17).
   */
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
          for (const p of this.hosts()) {
            if (!p.online) continue; // offline node, or the controller paused for disk space (#60)
            for (const profile of this.d.store.listProfiles()) {
              const want = this.standbyWanted(profile, p);
              const extra = this.standbys(profile.id, p.host.id).filter((r) => r.ready).slice(want);
              if (p.host.id !== "local" && p.online && extra.length) {
                for (const r of extra) r.cancelled = true;
                await this.rmRunners(extra);
              }
              while (!this.draining && !this.stopping && !this.crashPaused.has(profile.id) && this.standbys(profile.id, p.host.id).length < want && this.countOn(p.host.id) < p.max) {
                try {
                  await this.spawn(profile, "standby", undefined, p.host);
                } catch (e) {
                  this.recordError(`standby spawn failed for ${profile.name}${p.host.id === "local" ? "" : ` on ${p.host.id}`}: ${(e as Error).message}`);
                  break;
                }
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

  /** Builds a pre-warm image on the controller (#79). */
  buildCacheImage(o: { dockerfile: string; files: Record<string, string>; tag: string; log: (line: string) => void }): Promise<number> {
    return this.local.buildImage(o);
  }

  /** Promotes a pre-warm candidate to the profile cache image after the credential check (#79). */
  promoteCacheImage(candidate: string, ref: string, baseImage: string): Promise<boolean> {
    return this.local.promoteCache(candidate, ref, baseImage);
  }

  /** Milliseconds until a cache image expires, or null when there is none (#87). */
  async cacheLeft(ref: string): Promise<number | null> {
    const created = await this.d.docker.imageCreated(ref);
    return created === null ? null : created + this.d.store.getSettings().cacheTtlDays * 86_400_000 - this.now();
  }

  /** The setup-step hash a cache image was pre-warmed with, if any (#79). */
  cacheLabel(ref: string): Promise<string | null> {
    return this.d.docker.imageLabel(ref, PREWARM_LABEL);
  }

  cacheValid(ref: string): Promise<boolean> {
    return this.local.cacheValid(ref, this.d.store.getSettings().cacheTtlDays);
  }

  async resolveImage(profile: Profile): Promise<{ image: string; fromCache: boolean }> {
    const base = profile.image || this.d.cfg.defaultImage;
    const ref = this.cacheRef(profile);
    if (profile.autoCommitCache && (await this.cacheValid(ref))) return { image: ref, fromCache: true };
    return { image: base, fromCache: false };
  }

  // ---------- egress audit (#61) ----------
  /** The helper container answering DNS for audited runners (host network; not reaped as a runner). */
  static readonly EGRESS_HELPER = "ghaar_egress_dns";
  private siblingDns: string | null | undefined;

  /** Audited local runners get their own resolver address; the helper is started on first use. */
  private async egressSpec(name: string, profile: Profile, host: RunnerHost): Promise<{ egress?: { resolvConf: string; siblingDns: string | null } }> {
    if (!this.d.egress || !profile.egressAudit || profile.isolated || host.id !== "local") return {};
    await this.ensureEgressHelper();
    return { egress: { resolvConf: this.d.egress.assign(name).resolvConf, siblingDns: this.siblingDns ?? null } };
  }

  async ensureEgressHelper(): Promise<void> {
    if (!(await this.d.docker.ps([`name=^${Orchestrator.EGRESS_HELPER}$`, "status=running"])).length) {
      await this.d.docker.rm([Orchestrator.EGRESS_HELPER]);
      await this.d.docker.run(["-d", "--name", Orchestrator.EGRESS_HELPER, "--restart", "unless-stopped", "--network", "host", "--no-healthcheck", "--label", "ghaar.kind=egress-dns", "-v", `${this.d.cfg.hostDataDir}/egress:/egress`, "--entrypoint", "bun", this.d.cfg.agentImage, "/app/src/egress-helper.ts", "/egress", "53", "/etc/resolv.conf"]);
      this.d.logs.publish("orchestrator", `[ghaar] egress audit: started ${Orchestrator.EGRESS_HELPER}`);
    }
    if (this.siblingDns === undefined) {
      // Siblings only get the gateway resolver if it really answers from a container: a host firewall that drops
      // bridge → host DNS would otherwise break their lookups, and audit mode must never block anything.
      const gw = await this.d.docker.bridgeGateway();
      this.d.egress!.setSiblingDns(gw);
      const ok = gw !== null && (await this.d.docker.probeDns(gw, this.d.cfg.agentImage));
      this.siblingDns = ok ? gw : null;
      this.d.egress!.setSiblingDns(this.siblingDns);
      if (!ok) this.d.logs.publish("orchestrator", `[ghaar] egress audit: containers can't reach the resolver on ${gw ?? "the bridge gateway"} (host firewall?); sibling-container lookups are not audited. Allow DNS (UDP+TCP 53) from docker0 to the host, e.g. NixOS: networking.firewall.interfaces.docker0.allowedUDPPorts = [ 53 ] (and allowedTCPPorts), or ufw allow in on docker0 to any port 53`);
    }
  }

  /** Repo + job a runner is working on, for egress attribution. */
  egressOwner(runner: string): Owner | null {
    const r = this.runners.get(runner);
    return r?.target && r.jobName ? { repo: r.target, job: r.jobName } : null;
  }

  // ---------- LAN actions/cache (#21) ----------
  /**
   * Runners on the controller (host network, not isolated) get a per-runner cache URL when LOCAL_CACHE_URL is set; the
   * token in it resolves to the runner's target, which scopes the cache.
   */
  private cacheEnv(r: RunnerState, profile: Profile, host: RunnerHost): { resultsUrl?: string; addHost?: string } {
    const base = this.d.store.getSettings().localCacheUrl;
    if (!base || host.id !== "local" || profile.isolated) return {};
    const u = new URL(base);
    r.cacheToken = randomId(16);
    const name = `${r.cacheToken}.${CACHE_HOST}`;
    return { resultsUrl: `${u.protocol}//${name}${u.port ? `:${u.port}` : ""}/`, addHost: `${name}:${u.hostname.replace(/^\[|\]$/g, "")}` };
  }

  /** Cache scope (target name) for a live runner's token; null while it has no job yet or once it's gone. */
  cacheScope(token: string): string | null {
    for (const r of this.runners.values()) if (r.cacheToken === token) return r.target;
    return null;
  }

  // ---------- spawning ----------
  async spawn(profile: Profile, kind: "standby" | "active", assign?: { target: Target; jit: string; name: string; jobId?: number; limits?: ResourceLimits }, host: RunnerHost = this.local): Promise<RunnerState> {
    const name = assign?.name ?? `ghaar-${randomId()}`;
    const r: RunnerState = {
      name,
      kind,
      node: host.id,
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
      lost: false,
      cold: kind === "active",
      tail: [],
      logHandle: null,
      exited: Promise.resolve(),
    };
    let markUp!: () => void;
    r.up = new Promise<void>((res) => (markUp = res));
    this.runners.set(name, r);
    try {
      const started = await host.start({
        name,
        kind,
        profileId: profile.id,
        image: profile.image || this.d.cfg.defaultImage,
        useCache: profile.autoCommitCache,
        cacheRef: r.cacheRef,
        cacheTtlDays: this.d.store.getSettings().cacheTtlDays,
        entrypoint: profile.entrypoint,
        extraFlags: profile.extraFlags,
        limits: assign?.limits ?? profile.limits,
        isolated: profile.isolated,
        ...(assign ? { jit: assign.jit } : {}),
        ...this.cacheEnv(r, profile, host),
        ...(await this.egressSpec(name, profile, host)),
      });
      r.fromCache = started.fromCache;
      if (started.fromCache) this.cacheUsedAt.set(r.cacheRef, this.now());
    } catch (e) {
      this.runners.delete(name);
      this.d.egress?.release(name);
      markUp();
      throw e;
    }
    r.ready = true;
    if (r.marks) r.marks.container = this.now();
    if (assign) host.writeAssignment?.(name, { targetId: assign.target.id, jobId: assign.jobId ?? null, assignedAt: r.assignedAt! });
    const where = host.id === "local" ? "" : ` on ${host.id}`;
    this.d.logs.publish(name, `[ghaar] ${kind} runner started${where} (${profile.name}${r.fromCache ? ", cached image" : ""})`);
    r.logHandle = host.logs(name, (line) => this.onLog(r, line));
    r.exited = host.wait(name).then((code) => this.handleExit(r, code));
    // Drain / kill-all may have run while this container was still being created.
    if (r.cancelled || (r.kind === "standby" && (this.draining || this.stopping))) await host.rm([name]);
    markUp();
    return r;
  }

  private hostOf(r: RunnerState): RunnerHost {
    return this.hostById(r.node)?.host ?? this.local;
  }

  /** Removes runners on their hosts (lost ones are skipped: their node is gone). */
  private async rmRunners(rs: RunnerState[]): Promise<void> {
    const byHost = new Map<RunnerHost, string[]>();
    for (const r of rs.filter((x) => !x.lost)) byHost.set(this.hostOf(r), [...(byHost.get(this.hostOf(r)) ?? []), r.name]);
    for (const [host, names] of byHost) await host.rm(names);
  }

  onLog(r: RunnerState, line: string): void {
    this.d.logs.publish(r.name, line);
    r.tail.push(line);
    if (r.tail.length > LOG_TAIL) r.tail.shift();
    if (r.marks && line.includes("Listening for Jobs")) r.marks.listening ??= this.now();
    // An adopted "standby" whose log shows it already got a JIT config was claimed before the restart (#83):
    // never hand it another job.
    if (r.kind === "standby" && line.includes("JIT config received")) r.kind = "active";
    const job = /Running job: (.+)$/.exec(line);
    if (job) {
      if (r.cold && !r.jobName) this.recordColdStart(r.node, this.now() - r.startedAt);
      r.jobName = job[1]!.trim();
      if (r.marks) r.marks.running ??= this.now();
      this.bootFailures.delete(r.profileId);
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

  /**
   * Hands a queued job to a warm standby runner, or spawns a fresh one on the best host. With `jobLabels`, only
   * hosts whose runners would offer every label are considered.
   */
  async dispatch(target: Target, jobId?: number, profileId = target.profileId, createdAt?: number, jobLabels?: string[], jobName?: string): Promise<boolean> {
    if (this.draining || this.stopping) return false;
    const token = await this.d.tokens.get(target.credentialId);
    const profile = this.d.store.getProfile(profileId);
    if (this.draining || this.stopping || !profile || !token) return false;
    if (this.crashPaused.has(profile.id)) {
      if (jobId !== undefined) this.waiting.set(jobId, { target: target.name, reason: `profile ${profile.name} paused: its runners keep failing at startup`, at: this.now() });
      return false;
    }
    if (this.activeForTarget(target.id) >= target.maxConcurrency) return false;
    // cpu-<n> / mem-<n>g labels size this one runner when SIZED_LABELS is on (#53)
    const { rest, sized } = splitSized(jobLabels ?? [], this.d.store.getSettings().sizedLabels);
    let limits: ResourceLimits | undefined;
    if (sized.length) {
      const r = sizedLimits(sized, profile.limits, this.sizeCaps(profile));
      if ("error" in r) {
        if (jobId !== undefined) this.waiting.set(jobId, { target: target.name, reason: r.error, at: this.now() });
        return false;
      }
      limits = r.limits;
    }
    jobLabels = jobLabels && rest;
    const req = this.placementRequest(profile, target, jobLabels, limits);
    // a standby only counts if its node is one the scheduler could pick for this job (ignoring capacity: it's already there)
    const allowed = (r: RunnerState) => schedule(this.nodeViews().filter((n) => n.id === r.node).map((n) => ({ ...n, used: 0, max: 1 })), req).node !== null;
    // a sized job boots its own runner: standbys run with the profile's limits
    const standby = limits ? undefined : [...this.runners.values()].find((r) => r.kind === "standby" && r.ready && !r.lost && r.profileId === profile.id && allowed(r));
    const place = standby ? this.hostById(standby.node)! : this.placeFor(profile, target, jobLabels, limits);
    // A fresh runner for a job with history gets an estimate as its limits, if it fits the controller (#92).
    const est = !standby && !limits && jobName && !profile.limits.cpus && !profile.limits.memory && !("reason" in place) && place.host.id === "local" ? estimate(this.d.store.jobHistory(target.name, jobName)) : null;
    const noRoom = est && this.noRoomFor(est);
    if (noRoom || "reason" in place) {
      const blocked = noRoom || (place as { reason: string }).reason;
      const vm = this.d.onNoRoom?.(est?.cpu ?? 2, est?.memMb ?? 4096) ?? null;
      if (jobId !== undefined) this.waiting.set(jobId, { target: target.name, reason: vm ? `${blocked}; ${vm}` : blocked, at: this.now() });
      return false;
    }
    if (jobId !== undefined) this.waiting.delete(jobId);
    const claim = (r: RunnerState) => {
      r.kind = "active";
      r.target = target.name;
      r.targetId = target.id;
      r.assignedAt = this.now();
      r.jobId = jobId ?? null;
    };
    const name = standby?.name ?? `ghaar-${randomId()}`;
    if (standby) {
      claim(standby);
      standby.marks = { ...(createdAt !== undefined ? { queued: createdAt } : {}), dispatched: this.now(), container: this.now() };
    }
    let jit: string;
    try {
      jit = await this.d.gh.generateJitConfig(target, token, name, [...runnerLabels(profile, target.labelAliases, place.labels), ...sized]);
    } catch (e) {
      if (standby) {
        standby.kind = "standby";
        standby.target = standby.targetId = standby.assignedAt = standby.jobId = null;
      }
      throw e;
    }
    if (standby) {
      try {
        await place.host.writeJit(name, jit);
      } catch (e) {
        // The standby can't receive its config (e.g. its tmp dir is gone): drop it rather than retry it forever.
        standby.cancelled = true;
        await this.rmRunners([standby]);
        throw e;
      }
      place.host.writeAssignment?.(name, { targetId: target.id, jobId: jobId ?? null, assignedAt: standby.assignedAt! });
      this.d.logs.publish(name, `[ghaar] standby assigned to ${target.name}`);
    } else {
      // Starting a container can take minutes on slow storage: don't make the next queued job wait for it.
      // The runner counts against capacity from here on (spawn registers it before its first await).
      const lim = limits ?? (est ? { cpus: String(est.cpu), memory: `${est.memMb}m` } : undefined);
      void this.spawn(profile, "active", { target, jit, name, jobId, ...(lim ? { limits: lim } : {}) }, place.host).catch(this.spawnFailed.bind(this, target.name, jobId));
      const fresh = this.runners.get(name)!;
      if (est) fresh.request = est;
      fresh.marks = { ...(createdAt !== undefined ? { queued: createdAt } : {}), dispatched: this.now() };
    }
    this.d.metrics?.dispatched(createdAt, !!standby);
    void this.reconcile();
    return true;
  }

  /** Why an estimated job doesn't fit the controller right now (requests × 1.5 overcommit), or null. */
  /** Whether any runner (job or standby) lives on this node. */
  nodeBusy(node: string): boolean {
    return [...this.runners.values()].some((r) => r.node === node);
  }

  private noRoomFor(est: Estimate): string | null {
    const host = (this.d.hostResources ?? defaultHostResources)();
    let cpu = 0;
    let mem = 0;
    for (const r of this.runners.values()) if (r.node === "local" && r.request) (cpu += r.request.cpu), (mem += r.request.memMb);
    const freeCpu = host.cpu * OVERCOMMIT - cpu;
    const freeMem = host.memMb * OVERCOMMIT - mem;
    if (est.cpu <= freeCpu && est.memMb <= freeMem) return null;
    return `needs ${est.cpu} CPU / ${(est.memMb / 1024).toFixed(1)} GB, ${Math.max(0, freeCpu).toFixed(1)} CPU / ${(Math.max(0, freeMem) / 1024).toFixed(1)} GB free`;
  }

  /** Records each start phase in the metrics once a job is running (#86). */
  private observePhases(p: StartPhases): void {
    for (const k of ["queue", "container", "boot", "assign"] as const) if (p[k] !== null) this.d.metrics?.startPhase[k].observe(p[k]!);
  }

  /** Samples CPU/memory of running jobs; keeps each runner's peak (#92). */
  async sampleUsage(): Promise<void> {
    const active = [...this.runners.values()].filter((r) => r.node === "local" && r.kind === "active" && r.ready);
    if (!active.length) return;
    // Sibling containers a job starts (services, container jobs) count towards its usage (#54).
    const siblings = new Map(await Promise.all(active.map(async (r) => [r.name, await this.d.docker.ps([`label=ghaar.parent=${r.name}`, "status=running"])] as const)));
    const stats = parseStats(await this.d.docker.stats([...active.map((r) => r.name), ...[...siblings.values()].flat()]));
    for (const r of active) {
      const all = [r.name, ...siblings.get(r.name)!].map((n) => stats.get(n)).filter((s) => s !== undefined);
      if (!all.length) continue;
      const cpu = all.reduce((n, s) => n + s.cpu, 0);
      const memMb = all.reduce((n, s) => n + s.memMb, 0);
      r.peak = { cpu: Math.max(r.peak?.cpu ?? 0, cpu), memMb: Math.max(r.peak?.memMb ?? 0, memMb) };
    }
  }

  /** A dispatched runner never came up: record it and hand the job back so it is offered again. */
  private spawnFailed(target: string, jobId: number | undefined, e: Error): void {
    this.recordError(`runner start for ${target} failed: ${e.message}`);
    if (jobId !== undefined) for (const fn of this.jobLostHandlers) fn(jobId);
  }

  async manualSpawn(profileId: number): Promise<RunnerState> {
    const profile = this.d.store.getProfile(profileId);
    if (!profile) throw new Error("profile not found");
    if (this.countOn("local") >= this.d.store.getSettings().globalMaxRunners) throw new Error("global runner limit reached");
    return this.spawn(profile, "standby");
  }

  // ---------- exit / reaping ----------
  async handleExit(r: RunnerState, code: number): Promise<void> {
    r.logHandle?.kill();
    const host = this.hostOf(r);
    // Ask before removal: only a live container can tell whether the kernel OOM-killed it.
    const oom = !r.lost && r.kind === "active" && !!r.jobName && !r.result && (await host.oomKilled(r.name));
    const profile = this.d.store.getProfile(r.profileId);
    let cleanup: JobCleanup | null = null;
    if (!r.lost) {
      await host.reapSiblings(r.name);
      if (code === 0 && r.result === "Succeeded" && r.kind === "active" && !r.timedOut && !r.cancelled && !r.fromCache && profile?.autoCommitCache) {
        await this.commitCache(r, host);
      }
      if (!(await this.keepForDebug(r, code, oom, profile?.debugMinutes ?? 0, host))) {
        await host.rm([r.name]);
        const texts = r.kind === "active" && r.targetId !== null && r.jobName ? ((await host.workflowTexts?.(r.name)) ?? []) : [];
        if (texts.length) for (const fn of this.workflowHandlers) fn(r.targetId!, texts);
        await host.cleanup(r.name);
        const verified = await host.verifyCleanup?.(r.name);
        cleanup = verified || r.commitRefused ? { ...verified, ...(r.commitRefused ? { commitRefused: r.commitRefused } : {}) } : null;
      }
    }
    this.runners.delete(r.name);
    this.d.egress?.release(r.name);
    // Died before running anything (bad image, broken entrypoint): one summary alert instead of one per job.
    const bootFailure = !r.jobName && !r.result && !r.cancelled && !r.lost && !r.timedOut && !this.stopping;
    if (bootFailure) await this.countBootFailure(r, profile?.name ?? r.profileName);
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
        cleanup,
        phases: r.marks ? startPhases(r.marks) : null,
        resources: r.peak || r.request ? { peakCpu: r.peak ? Math.round(r.peak.cpu * 100) / 100 : null, peakMemMb: r.peak ? Math.round(r.peak.memMb) : null, ...(r.request ? { reqCpu: r.request.cpu, reqMemMb: r.request.memMb, reason: r.request.reason } : {}) } : null,
      });
      this.d.metrics?.jobDuration.observe(job.durationSec);
      if (job.phases) this.observePhases(job.phases);
      this.d.logs.publish(r.name, `[ghaar] ${status === "succeeded" ? "✔ succeeded" : `✖ ${status}`}: ${job.jobName}`);
      if (!r.jobName && r.jobId !== null && !r.cancelled) for (const fn of this.jobLostHandlers) fn(r.jobId);
      // GitHub may have handed this runner a different queued job: free the one it was spawned for (#69).
      if (r.jobName && r.jobId !== null) for (const fn of this.jobReleasedHandlers) fn(r.jobId);
      if (cleanup && (cleanup.ok === false || cleanup.commitRefused)) await this.reportCleanup(r, job.jobName, cleanup);
      if (status === "infra") {
        const why = r.lost ? `node ${r.node} lost` : oom ? "OOM-killed" : `exit ${code}`;
        await this.d.alert({ title: `Job hit an infrastructure failure: ${job.jobName}`, message: `${r.target} · ${r.name} · ${why} — re-running`, severity: "warning", ...(await this.jobAlertDetails(r, job.jobName)) });
        void this.rerunAfterInfraFailure(r);
      }
      if ((status === "failed" || status === "timeout") && !bootFailure) {
        await this.d.alert({ title: `Job ${status}: ${job.jobName}`, message: `${r.target} · ${r.name} · ${job.durationSec}s (exit ${code})`, severity: "error", ...(await this.jobAlertDetails(r, job.jobName)) });
      }
    }
    void this.reconcile();
  }

  /** A failed/timed-out job on a profile with debug minutes, on the controller: hand the container to debug mode (#20). */
  private async keepForDebug(r: RunnerState, code: number, oom: boolean, minutes: number, host: RunnerHost): Promise<boolean> {
    if (!this.d.debug || !minutes || r.kind !== "active" || !r.target || r.cancelled || host.id !== "local") return false;
    const status = this.jobStatus(r, code, oom);
    if (status !== "failed" && status !== "timeout") return false;
    return (await this.d.debug.keep(r.name, minutes, r.target, r.jobName ?? "(unknown)")) !== null;
  }

  /**
   * Fields and a link to the job on GitHub for an alert (#55). The runner may have run any queued job, so ask GitHub
   * which one; if that fails, link the repo's Actions page.
   */
  private async jobAlertDetails(r: RunnerState, jobName: string): Promise<Pick<Alert, "fields" | "links">> {
    const fields = [
      { name: "target", value: r.target ?? "" },
      { name: "job", value: jobName },
      { name: "runner", value: r.node === "local" ? r.name : `${r.name} @ ${r.node}` },
    ];
    const target = this.d.store.listTargets().find((t) => t.id === r.targetId);
    try {
      const token = target && (await this.d.tokens.get(target.credentialId));
      const job = target && token ? await this.d.gh.findJobByRunner(token, target, r.name) : null;
      if (job) return { fields, links: [{ label: "Open job on GitHub", url: `https://github.com/${job.repo}/runs/${job.id}` }] };
    } catch {
      /* best effort: fall back to the Actions page */
    }
    return { fields, links: [{ label: "GitHub Actions", url: `https://github.com/${r.target}${r.target?.includes("/") ? "/actions" : ""}` }] };
  }

  /** Seconds between "is the lost job marked failed yet?" checks (GitHub needs a few minutes to notice). */
  rerunDelayMs = 30_000;
  /** Targets already alerted that their credential may not re-run jobs (once per process, #70). */
  private rerunDenied = new Set<number>();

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
      if (e instanceof GitHubError && e.status === 403 && r.targetId !== null) {
        if (this.rerunDenied.has(r.targetId)) return;
        this.rerunDenied.add(r.targetId);
        const fix =
          "Grant the GitHub App \"Actions: Read and write\" (App settings → Permissions & events), then accept the new permissions on the installation; a PAT needs the repo + workflow scopes";
        this.d.logs.publish("orchestrator", `[ghaar] error: ${r.target} may not re-run jobs (GitHub 403). ${fix}`);
        await this.d.alert({ title: "Can't re-run jobs after infrastructure failures", message: `${r.target}: GitHub refused the re-run (403). ${fix}.` });
        return;
      }
      this.d.logs.publish("orchestrator", `[ghaar] error: re-run after infrastructure failure failed: ${(e as Error).message}`);
    }
  }

  /** Called with the GitHub job id when a dispatched runner exits without ever running its job. */
  /** Workflow files seen in a finished job's checkout: pre-warming works without Contents API access (#79). */
  onWorkflows(fn: (targetId: number, texts: string[]) => void): void {
    this.workflowHandlers.add(fn);
  }

  onJobLost(fn: (jobId: number) => void): void {
    this.jobLostHandlers.add(fn);
  }

  /** Called with the dispatched GitHub job id when its runner exits after running a job (maybe another one). */
  onJobReleased(fn: (jobId: number) => void): void {
    this.jobReleasedHandlers.add(fn);
  }

  jobStatus(r: RunnerState, code: number, oom = false): JobStatus {
    if (r.timedOut) return "timeout";
    if (r.cancelled) return "cancelled";
    if (r.result) return r.result === "Succeeded" ? "succeeded" : r.result === "Canceled" ? "cancelled" : "failed";
    // Died mid-job without the runner reporting a result: OOM kill, signal (128+n), lost container or node.
    if (r.jobName && (oom || r.lost || code >= 128 || code < 0)) return "infra";
    // A runner that never picked up its job (crashed at boot, bad image) is a failure even on exit 0.
    return code === 0 && r.jobName ? "succeeded" : "failed";
  }

  /**
   * Docker on the containerd snapshotter can't commit runner containers: it fails to export the mountpoints
   * created for their bind mounts. Once seen, job commits stop (until restart) and pre-warm builds the cache.
   */
  commitUnsupported = false;

  private async commitCache(r: RunnerState, host: RunnerHost): Promise<void> {
    if (this.commitUnsupported) return;
    try {
      if (await host.commitCache(r.name, r.cacheRef, this.d.store.getSettings().cacheTtlDays)) this.d.logs.publish(r.name, `[ghaar] cached image saved as ${r.cacheRef}`);
    } catch (e) {
      if (e instanceof CommitRefused) {
        r.commitRefused = e.files;
        this.d.logs.publish(r.name, `[ghaar] ${e.message}`);
      } else if (/failed to export layer|CreateDiff/.test((e as Error).message)) {
        this.commitUnsupported = true;
        this.d.logs.publish("orchestrator", "[ghaar] this Docker setup can't commit runner containers (containerd snapshotter + bind mounts), so cache images come from pre-warm builds only; job commits are off until restart");
      } else this.recordError(`cache commit failed: ${(e as Error).message}`);
    }
  }

  /** Leftovers were found (and removed) or a cache commit was refused: count it, log it, alert (#62). */
  private async reportCleanup(r: RunnerState, jobName: string, c: JobCleanup): Promise<void> {
    const parts = c.leftover ? Object.entries(c.leftover).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`) : [];
    if (parts.length) this.d.metrics?.cleanupLeftover();
    const what = [...(parts.length ? [`left behind ${parts.join(", ")} (removed${c.errors?.length ? `, with errors: ${c.errors.join("; ")}` : ""})`] : []), ...(c.commitRefused ? [`cache not saved: credential files ${c.commitRefused.join(", ")}`] : [])].join("; ");
    this.d.logs.publish(r.name, `[ghaar] cleanup check: ${what}`);
    await this.d.alert({ title: `Cleanup check: ${jobName}`, message: `${r.target} · ${r.name}: ${what}`, severity: "warning", fields: [{ name: "target", value: r.target ?? "" }, { name: "runner", value: r.name }] });
  }

  async checkWatchdog(): Promise<void> {
    const kills: RunnerState[] = [];
    for (const r of this.runners.values()) {
      if (r.kind !== "active" || r.assignedAt === null || r.timedOut) continue;
      const limit = (this.d.store.getProfile(r.profileId)?.maxJobMinutes ?? this.d.cfg.maxJobMinutes) * 60_000;
      if (this.now() - r.assignedAt > limit) {
        r.timedOut = true;
        kills.push(r);
        this.d.logs.publish(r.name, `[ghaar] ✖ MAX_JOB_MINUTES exceeded, killing runner`);
      }
    }
    await this.rmRunners(kills);
  }

  // ---------- operator actions ----------
  async drain(): Promise<void> {
    this.draining = true;
    await this.rmRunners([...this.runners.values()].filter((r) => r.kind === "standby"));
  }

  resume(): void {
    this.draining = false;
    this.resumeProfile();
  }

  /** Lifts the crash-loop pause for one profile (after it was edited) or all of them. */
  resumeProfile(id?: number): void {
    for (const p of id === undefined ? [...this.crashPaused] : [id]) {
      this.crashPaused.delete(p);
      this.bootFailures.delete(p);
    }
    void this.reconcile();
  }

  private async countBootFailure(r: RunnerState, profileName: string): Promise<void> {
    const n = (this.bootFailures.get(r.profileId) ?? 0) + 1;
    this.bootFailures.set(r.profileId, n);
    if (n < BOOT_FAILURE_LIMIT || this.crashPaused.has(r.profileId)) return;
    this.crashPaused.add(r.profileId);
    this.recordError(`profile ${profileName}: ${n} runners in a row died before running a job; spawning paused until the profile is saved or resumed`);
    await this.d.alert({
      title: `Runners keep failing at startup: ${profileName}`,
      message: `${n} runners in a row exited before running a job, so GHAAR stopped starting runners for this profile. Fix the profile (image, entrypoint, extra flags) and save it, or press resume. Queued jobs wait on GitHub.`,
      severity: "error",
      fields: [{ name: "last output", value: r.tail.slice(-8).join("\n") || "(none)" }],
    });
  }

  async killAll(): Promise<void> {
    const all = [...this.runners.values()];
    for (const r of all) r.cancelled = true;
    await this.rmRunners(all);
    // A runner still being created has no real exit promise yet: wait for its start to settle first.
    await Promise.all(all.map((r) => r.up));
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
      nodes: this.nodeViews().map(({ id, online, used, max }) => ({ id, online, used, max })),
      crashPaused: [...this.crashPaused].map((id) => ({ id, name: this.d.store.getProfile(id)?.name ?? String(id) })),
      waiting: [...this.waiting].filter(([, w]) => this.now() - w.at < WAITING_TTL_MS).map(([jobId, w]) => ({ jobId, ...w })),
      runners: [...this.runners.values()].map((r) => ({
        name: r.name,
        kind: r.kind,
        node: r.node,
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
