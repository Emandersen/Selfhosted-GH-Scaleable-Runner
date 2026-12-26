/**
 * Everything that has to happen on the machine a runner container lives on: its directories, its copy of the
 * actions runner, the JIT handoff file, docker run/logs/wait/rm, the commit cache and cleanup (#15).
 * The controller's own machine is a LocalHost; a remote agent runs a LocalHost and the controller talks to it
 * through a RemoteHost (src/nodes.ts) that implements the same interface.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import type { Docker } from "./docker.ts";
import type { Exec } from "./exec.ts";
import { latestRunnerAsset, type FetchFn } from "./github.ts";
import { buildRunArgs } from "./runner-spec.ts";
import { patchResultsUrl } from "./cache-server.ts";
import { credentialFiles, verifyCleanup, type CleanupResult } from "./verify-cleanup.ts";

/** A cache commit was refused because the container's diff holds credential files (#62). */
export class CommitRefused extends Error {
  constructor(readonly files: string[]) {
    super(`cache commit refused: credential files in the container: ${files.join(", ")}`);
  }
}
import type { ResourceLimits } from "./types.ts";
import { detectGpus, type Gpu } from "./gpu.ts";

/** What the controller asks a host to start. Paths are the host's business. */
export interface ContainerSpec {
  name: string;
  kind: "standby" | "active";
  profileId: number;
  /** Base image (profile image or the default). */
  image: string;
  /** Use the committed cache image `cacheRef` when it is younger than `cacheTtlDays`. */
  useCache: boolean;
  cacheRef: string;
  cacheTtlDays: number;
  entrypoint: string;
  extraFlags: string;
  limits?: ResourceLimits;
  isolated?: boolean;
  /** JIT config for an active runner (written to the .jit handoff file before the container starts). */
  jit?: string;
  /** LAN actions/cache (#21): ACTIONS_RESULTS_URL for the runner; its worker is patched so the value reaches actions. */
  resultsUrl?: string;
  /** `name:ip` for the runner's /etc/hosts (the LAN cache host name, #21). */
  addHost?: string;
  /** Egress audit (#61): the runner's own resolv.conf (host path) and the resolver its siblings use. */
  egress?: { resolvConf: string; siblingDns: string | null };
}

export interface HostInventory {
  arch: string;
  cpus: number;
  memBytes: number;
  diskFreeBytes: number;
  runnerVersion: string | null;
  /** Detected at start (#72); absent on agents that predate it. */
  gpus?: Gpu[];
}

export interface LineStream {
  kill(): void;
}

export interface RunnerHost {
  /** "local", or the node's name. */
  readonly id: string;
  /** Runner architecture label: x64 or arm64. */
  readonly arch: string;
  /** Prepares directories and the runner copy, then starts the container. Cleans up after itself on failure. */
  start(spec: ContainerSpec): Promise<{ fromCache: boolean }>;
  /** Hands a JIT config to a waiting standby runner. */
  writeJit(name: string, jit: string): Promise<void>;
  logs(name: string, onLine: (line: string) => void): LineStream;
  /** Resolves with the container's exit code. */
  wait(name: string): Promise<number>;
  oomKilled(name: string): Promise<boolean>;
  reapSiblings(name: string): Promise<void>;
  /** Commits the container as `ref` unless a fresh one exists. */
  commitCache(name: string, ref: string, ttlDays: number, labels?: Record<string, string>, replace?: boolean): Promise<boolean>;
  /** Post-job cleanup verification (#62); hosts that can't check leave it out. */
  verifyCleanup?(name: string): Promise<CleanupResult>;
  /** Workflow + composite-action YAML from the repo a finished job checked out (pre-warm, #79). */
  workflowTexts?(name: string): Promise<string[]>;
  rm(names: string[]): Promise<void>;
  /** Removes the runner's directories. */
  cleanup(name: string): Promise<void>;
  pull(image: string): Promise<void>;
  /** Removes leftovers of earlier runs (containers, directories). */
  hygiene(keep?: string[]): Promise<void>;
  /** Which target/job a runner serves, kept next to it so a restarted orchestrator can adopt it (#83). */
  writeAssignment?(name: string, a: Assignment): void;
}

const RUNNER_VERSION_FILE = ".ghaar-runner-version";
/** Everything GHAAR may have started, including legacy (pre-rename) ghr-* names and labels. */
const HYGIENE_FILTERS = ["name=^ghaar-", "label=ghaar.parent", "name=^ghr-", "label=ghr.parent"];
const HOOKS = ["docker-tmp-wrapper.sh", "cleanup-tmp.sh", "runner-entrypoint.sh"];
export const CACHE_DIRS = ["toolcache", "pkg/composer", "pkg/npm", "pkg/pip", "pkg/go"];

export interface Assignment {
  targetId: number;
  jobId: number | null;
  assignedAt: number;
}

/** A runner container that was still running when the orchestrator started (#83). */
export interface Adoptable {
  name: string;
  profileId: number;
  assignment: Assignment | null;
}

export interface LocalHostConfig {
  /** Data dir as seen by this process / by the docker host (bind mounts). */
  dataDir: string;
  hostDataDir: string;
  /** Tmp root; mounted at the identical path inside this process. */
  hostTmpDir: string;
  hooksSourceDir: string;
  dockerBin: string;
  wipeImage: string;
}

export interface LocalHostDeps {
  cfg: LocalHostConfig;
  docker: Docker;
  exec: Exec;
  fetch: FetchFn;
  /** Progress and problems ("[ghaar] …" lines). */
  log: (line: string) => void;
  error: (msg: string) => void;
  now?: () => number;
  /** Node arch for runner downloads and labels; defaults to this process's. */
  arch?: string;
}

/** Runner architecture label for a Node.js arch. */
export function runnerArch(nodeArch: string): string {
  return nodeArch === "arm64" ? "arm64" : "x64";
}

export class LocalHost implements RunnerHost {
  readonly id: string = "local";
  readonly arch: string;
  /** In-flight runner dist swap; starts wait for it. */
  private updating: Promise<void> | null = null;
  private commitLocks = new Set<string>();
  private now: () => number;

  constructor(private d: LocalHostDeps) {
    this.arch = d.arch ?? runnerArch(process.arch);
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
  /** Hooks, cache dirs, leftovers from earlier runs, and the actions runner. */
  /** Prepares the host; returns runner containers that are still running, to be adopted rather than killed (#83). */
  async init(): Promise<Adoptable[]> {
    this.installHooks();
    for (const dir of CACHE_DIRS) mkdirSync(join(this.d.cfg.dataDir, ".cache", dir), { recursive: true });
    mkdirSync(this.d.cfg.hostTmpDir, { recursive: true });
    // Only runners whose directories survived can be handed a job or cleaned up properly.
    const live = (await this.d.docker.runningRunners()).filter((r) => /^ghaar-[0-9a-f]+$/.test(r.name) && existsSync(join(this.localTmpRoot(r.name), "tmp")));
    const adopt = live.map((r) => ({ name: r.name, profileId: r.profileId, assignment: this.readAssignment(r.name) }));
    await this.hygiene(adopt.map((a) => a.name));
    await this.ensureRunnerDist();
    return adopt;
  }

  writeAssignment(name: string, a: Assignment): void {
    writeFileSync(join(this.localTmpRoot(name), "assignment.json"), JSON.stringify(a));
  }

  private readAssignment(name: string): Assignment | null {
    const f = join(this.localTmpRoot(name), "assignment.json");
    try {
      return JSON.parse(readFileSync(f, "utf8")) as Assignment;
    } catch {
      return null;
    }
  }

  installHooks(): void {
    const dest = join(this.d.cfg.dataDir, "hooks");
    mkdirSync(dest, { recursive: true });
    for (const h of HOOKS) {
      copyFileSync(join(this.d.cfg.hooksSourceDir, h), join(dest, h));
      chmodSync(join(dest, h), 0o755);
    }
  }

  /** Reaps GHAAR containers and their directories, except the runners in `keep` (adopted after a restart). */
  async hygiene(keep: string[] = []): Promise<void> {
    // Also reaps containers from installs that predate the GHAAR rename (ghr-* / ghr.parent).
    const names = new Set<string>();
    for (const filter of HYGIENE_FILTERS) for (const n of await this.d.docker.ps([filter])) names.add(n);
    // Siblings a kept runner's job started (services, container jobs) belong to it too.
    const kept = new Set(keep);
    for (const k of keep) for (const n of await this.d.docker.ps([`label=ghaar.parent=${k}`])) kept.add(n);
    await this.d.docker.rm([...names].filter((n) => !kept.has(n)));
    await this.wipeChildren(this.d.cfg.hostTmpDir, this.d.cfg.hostTmpDir, (n) => (n.startsWith("ghaar-") || n.startsWith("ghr-")) && !kept.has(n));
    const runners = join(this.d.cfg.dataDir, "runners");
    await this.wipeChildren(runners, join(this.d.cfg.hostDataDir, "runners"), (n) => !kept.has(n));
  }

  private async wipeChildren(localDir: string, hostDir: string, filter: (n: string) => boolean): Promise<void> {
    if (!existsSync(localDir)) return;
    for (const n of readdirSync(localDir).filter(filter)) await this.wipe(join(localDir, n), join(hostDir, n));
  }

  /**
   * Removes a directory; falls back to a root container when job files are root-owned.
   * Async rm runs off the event loop: a job's workspace can be 100k+ files, and a synchronous
   * delete froze the web UI for tens of seconds after every job on a busy disk.
   */
  async wipe(localPath: string, hostPath: string): Promise<void> {
    try {
      await rm(localPath, { recursive: true, force: true });
    } catch {
      await this.d.exec.run([this.d.cfg.dockerBin, "run", "--rm", "-v", `${hostPath}:/wipe`, this.d.cfg.wipeImage, "sh", "-c", "rm -rf /wipe/* /wipe/.[!.]* /wipe/..?*"]);
      try {
        await rm(localPath, { recursive: true, force: true });
      } catch (e) {
        this.d.error(`could not remove ${localPath}: ${(e as Error).message}`);
      }
    }
  }

  async ensureRunnerDist(): Promise<void> {
    if (existsSync(join(this.runnerDistDir, "run.sh"))) return;
    await this.installRunner(await latestRunnerAsset(this.d.fetch, this.arch));
  }

  /** Installed actions-runner version, or null for installs that predate version tracking. */
  runnerVersion(): string | null {
    const f = join(this.runnerDistDir, RUNNER_VERSION_FILE);
    return existsSync(f) ? readFileSync(f, "utf8").trim() : null;
  }

  /**
   * Keeps the runner current (GitHub rejects runners that fall too far behind). Downloads next to the live
   * dist and swaps directories; starts wait for the swap so a copy never sees a half-installed runner.
   */
  async updateRunner(): Promise<string | null> {
    const asset = await latestRunnerAsset(this.d.fetch, this.arch);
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
    this.d.log(`[ghaar] downloading actions runner ${asset.version}`);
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

  inventory(): HostInventory {
    let diskFreeBytes = 0;
    try {
      const s = statfsSync(this.d.cfg.dataDir);
      diskFreeBytes = s.bavail * s.bsize;
    } catch {
      // unknown
    }
    return { arch: this.arch, cpus: cpus().length, memBytes: totalmem(), diskFreeBytes, runnerVersion: this.runnerVersion(), gpus: this.gpus };
  }

  /** GPUs on this machine (#72); call once at start (tests don't, so they never see the test machine's GPUs). */
  gpus: Gpu[] = [];
  async detectGpus(sysDrm?: string): Promise<Gpu[]> {
    this.gpus = await detectGpus(this.d.exec, sysDrm);
    return this.gpus;
  }

  // ---------- caching ----------
  async cacheValid(ref: string, ttlDays: number): Promise<boolean> {
    if (ttlDays <= 0) return false;
    const created = await this.d.docker.imageCreated(ref);
    return created !== null && this.now() - created < ttlDays * 86_400_000;
  }

  async commitCache(name: string, ref: string, ttlDays: number, labels: Record<string, string> = {}, replace = false): Promise<boolean> {
    if (this.commitLocks.has(ref)) return false;
    this.commitLocks.add(ref);
    try {
      if (!replace && (await this.cacheValid(ref, ttlDays))) return false;
      // Commit to a candidate tag first and only promote it when clean: never bake credentials into an image
      // every later job starts from (#62). Paths the base image already has are not the job's.
      const candidate = `${ref.replace(/:[^:/]*$/, "")}:candidate-${name}`;
      await this.d.docker.commit(name, candidate, labels);
      return await this.promoteCache(candidate, ref, await this.d.docker.containerImage(name));
    } finally {
      this.commitLocks.delete(ref);
    }
  }

  /** Tags a candidate image as the cache image if it holds no credential files its base lacks; drops the candidate. */
  async promoteCache(candidate: string, ref: string, baseImage: string): Promise<boolean> {
    try {
      const base = await this.baseCredentials(baseImage);
      const creds = credentialFiles((await this.d.docker.credentialScan(candidate)).map((p) => `A ${p}`).join("\n")).filter((p) => !base.has(p));
      if (creds.length) throw new CommitRefused(creds);
      await this.d.docker.tag(candidate, ref);
      return true;
    } finally {
      await this.d.docker.rmi(candidate);
    }
  }

  /** Builds an image from a generated Dockerfile plus files, in a throwaway context dir. */
  async buildImage(o: { dockerfile: string; files: Record<string, string>; tag: string; log: (line: string) => void }): Promise<number> {
    const dir = await mkdtemp(join(this.d.cfg.dataDir, ".build-"));
    try {
      await Bun.write(join(dir, "Dockerfile"), o.dockerfile);
      for (const [f, text] of Object.entries(o.files)) await Bun.write(join(dir, f), text);
      return await this.d.docker.build(dir, o.tag, o.log);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private baseCreds = new Map<string, Set<string>>();

  private async baseCredentials(image: string): Promise<Set<string>> {
    const known = this.baseCreds.get(image);
    if (known) return known;
    const s = new Set(await this.d.docker.credentialScan(image));
    this.baseCreds.set(image, s);
    return s;
  }

  // ---------- runners ----------
  async start(s: ContainerSpec): Promise<{ fromCache: boolean }> {
    try {
      const tmp = join(this.localTmpRoot(s.name), "tmp");
      mkdirSync(tmp, { recursive: true });
      chmodSync(tmp, 0o1777);
      mkdirSync(join(this.localTmpRoot(s.name), "toolcache"), { recursive: true });
      // fs.chmod drops the sticky bit under Bun; chmod(1) keeps it.
      await this.d.exec.run(["chmod", "1777", tmp]);
      const runnerDir = this.localRunnerDir(s.name);
      mkdirSync(runnerDir, { recursive: true });
      await this.updating;
      const cp = await this.d.exec.run(["cp", "-a", "--reflink=auto", `${this.runnerDistDir}/.`, runnerDir]);
      if (cp.code !== 0) throw new Error(`copying actions-runner failed: ${cp.stderr}`);
      if (s.resultsUrl) patchResultsUrl(join(runnerDir, "bin", "Runner.Worker.dll"));
      if (s.jit) await this.writeJit(s.name, s.jit);
      const fromCache = s.useCache && (await this.cacheValid(s.cacheRef, s.cacheTtlDays));
      await this.d.docker.run(
        buildRunArgs({
          name: s.name,
          kind: s.kind,
          profileId: s.profileId,
          image: fromCache ? s.cacheRef : s.image,
          entrypoint: s.entrypoint,
          extraFlags: s.extraFlags,
          limits: s.limits,
          isolated: s.isolated,
          hostTmp: join(this.d.cfg.hostTmpDir, s.name, "tmp"),
          hostRunnerDir: this.hostRunnerDir(s.name),
          hostDataDir: this.d.cfg.hostDataDir,
          ...(s.resultsUrl ? { env: { ACTIONS_RESULTS_URL: s.resultsUrl } } : {}),
          ...(s.addHost ? { addHosts: [s.addHost] } : {}),
          ...(s.egress ? { resolvConf: s.egress.resolvConf } : {}),
          ...(s.egress?.siblingDns ? { env: { ...(s.resultsUrl ? { ACTIONS_RESULTS_URL: s.resultsUrl } : {}), GHAAR_SIBLING_DNS: s.egress.siblingDns } } : {}),
        }),
      );
      return { fromCache };
    } catch (e) {
      await this.d.docker.rm([s.name]);
      await this.cleanup(s.name);
      throw e;
    }
  }

  async writeJit(name: string, jit: string): Promise<void> {
    const file = this.jitPath(name);
    const tmpFile = `${file}.part`;
    writeFileSync(tmpFile, jit, { mode: 0o600 });
    chmodSync(tmpFile, 0o600);
    renameSync(tmpFile, file);
  }

  logs(name: string, onLine: (line: string) => void): LineStream {
    return this.d.docker.logs(name, onLine);
  }

  wait(name: string): Promise<number> {
    return this.d.docker.wait(name);
  }

  oomKilled(name: string): Promise<boolean> {
    return this.d.docker.oomKilled(name);
  }

  async reapSiblings(name: string): Promise<void> {
    await this.d.docker.reapSiblings(name);
  }

  rm(names: string[]): Promise<void> {
    return this.d.docker.rm(names);
  }

  async cleanup(name: string): Promise<void> {
    await this.wipe(this.localTmpRoot(name), join(this.d.cfg.hostTmpDir, name));
    await this.wipe(this.localRunnerDir(name), this.hostRunnerDir(name));
  }

  async workflowTexts(name: string): Promise<string[]> {
    const work = join(this.localRunnerDir(name), "_work");
    const texts: string[] = [];
    // _work/<repo>/<repo>/ is where actions/checkout puts the repository
    // (Bun.Glob doesn't support nested braces, hence two patterns; dot: true because of .github)
    for (const pat of ["*/*/.github/workflows/*.{yml,yaml}", "*/*/.github/actions/*/action.{yml,yaml}"]) {
      if (existsSync(work)) for await (const f of new Bun.Glob(pat).scan({ cwd: work, onlyFiles: true, dot: true })) texts.push(await Bun.file(join(work, f)).text());
    }
    return texts;
  }

  /** After cleanup: nothing of the job may be left; whatever is gets removed and reported (#62). */
  verifyCleanup(name: string): Promise<CleanupResult> {
    return verifyCleanup(name, {
      leftovers: this.d.docker.leftovers.bind(this.d.docker),
      remove: this.d.docker.removeLeftovers.bind(this.d.docker),
      dirsLeft: (n) => [this.localTmpRoot(n), this.localRunnerDir(n)].filter((p) => existsSync(p)),
      wipe: this.cleanup.bind(this),
    });
  }

  pull(image: string): Promise<void> {
    return this.d.docker.pull(image);
  }
}
