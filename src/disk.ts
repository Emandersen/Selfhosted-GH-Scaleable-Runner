/**
 * Disk-pressure guard (#60). Watches free space where GHAAR writes (data dir: runner copies, caches, committed images
 * usually share its filesystem; and the tmp dir). Below DISK_LOW_PCT it prunes, cheapest/safest first, until free
 * space is back above DISK_HIGH_PCT. Below DISK_CRITICAL_PCT the controller stops starting runners and alerts once.
 *
 * Never touched: images a live runner uses, and any container that isn't a stopped `ghaar-` runner.
 */
import type { Alert } from "./alerts.ts";
import { statfsSync } from "node:fs";
import type { CacheImage, Docker } from "./docker.ts";

/** Free/total bytes of the filesystem holding a path. */
export function fsSpace(path: string): DiskSpace {
  const s = statfsSync(path);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

/** The real operations: statfs + docker. */
export function dockerDiskOps(docker: Docker): DiskOps {
  return {
    space: fsSpace,
    pruneDangling: docker.pruneDangling.bind(docker),
    stoppedRunners: docker.stoppedRunners.bind(docker),
    rm: docker.rm.bind(docker),
    pruneBuildCache: docker.pruneBuildCache.bind(docker),
    cacheImages: docker.listImages.bind(docker, "ghaar-cache/*"),
    rmi: docker.rmi.bind(docker),
  };
}

/** Writes a prune report to the audit log (bindable for main.ts). */
export function auditPrune(store: { addAudit(e: { actor: string; action: string; status: number; ip: string; detail: string }): void }, detail: string): void {
  store.addAudit({ actor: "ghaar", action: "disk prune", status: 200, ip: "", detail });
}

export interface DiskSpace {
  free: number;
  total: number;
}

export interface DiskOps {
  /** Free/total bytes of the filesystem holding a path. */
  space(path: string): DiskSpace;
  /** `docker image prune -f` (dangling layers only). */
  pruneDangling(): Promise<void>;
  /** Stopped `ghaar-*` containers. Never anything else. */
  stoppedRunners(): Promise<string[]>;
  rm(names: string[]): Promise<void>;
  /** `docker builder prune -f`. */
  pruneBuildCache(): Promise<void>;
  /** Committed runner cache images (ghaar-cache/*). */
  cacheImages(): Promise<CacheImage[]>;
  rmi(ref: string): Promise<void>;
}

export interface DiskSettings {
  diskLowPct: number;
  diskHighPct: number;
  diskCriticalPct: number;
  /** Docker's build cache is host-wide (can't be limited to GHAAR's): pruned only when opted in. */
  diskPruneBuildCache: boolean;
}

export interface DiskDeps {
  paths: string[];
  ops: DiskOps;
  settings: () => DiskSettings;
  /** Image refs live runners use right now (never pruned). */
  inUse: () => Set<string>;
  /** The controller stops (true) / resumes (false) starting runners. */
  pause: (paused: boolean) => void;
  alert: (a: Alert) => Promise<unknown>;
  log: (line: string) => void;
  audit: (detail: string) => void;
}

export interface DiskStatus {
  freePct: number;
  path: string;
  paused: boolean;
  lastPrune: { at: number; freedBytes: number; steps: string[] } | null;
}

export class DiskGuard {
  private paused = false;
  private running: Promise<void> | null = null;
  private last: DiskStatus["lastPrune"] = null;

  constructor(
    private d: DiskDeps,
    private now: () => number = Date.now,
  ) {}

  /** The fullest watched filesystem. */
  worst(): { path: string; freePct: number; free: number } {
    return this.d.paths
      .map((path) => {
        const s = this.d.ops.space(path);
        return { path, free: s.free, freePct: s.total ? (s.free / s.total) * 100 : 100 };
      })
      .sort((a, b) => a.freePct - b.freePct)[0]!;
  }

  status(): DiskStatus {
    const w = this.worst();
    return { freePct: Math.round(w.freePct * 10) / 10, path: w.path, paused: this.paused, lastPrune: this.last };
  }

  /** Call periodically; one check at a time. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.check().finally(() => (this.running = null));
    return this.running;
  }

  private async check(): Promise<void> {
    const s = this.d.settings();
    if (this.worst().freePct < s.diskLowPct) await this.prune(s);
    const w = this.worst();
    if (!this.paused && w.freePct < s.diskCriticalPct) {
      this.paused = true;
      this.d.pause(true);
      this.d.log(`[ghaar] disk: ${w.path} has ${w.freePct.toFixed(1)}% free (< ${s.diskCriticalPct}%): not starting new runners`);
      await this.d.alert({ title: "Disk critically full: not starting runners", message: `${w.path} has ${w.freePct.toFixed(1)}% free after pruning (critical < ${s.diskCriticalPct}%). Free space on the host; GHAAR resumes by itself.`, severity: "error" });
    } else if (this.paused && w.freePct >= s.diskCriticalPct) {
      this.paused = false;
      this.d.pause(false);
      this.d.log(`[ghaar] disk: ${w.path} back to ${w.freePct.toFixed(1)}% free: starting runners again`);
      await this.d.alert({ title: "Disk space recovered", message: `${w.path} has ${w.freePct.toFixed(1)}% free; starting runners again.`, severity: "info" });
    }
  }

  /** Prunes step by step until the worst path is above the high watermark. */
  async prune(s: DiskSettings): Promise<void> {
    const before = this.worst();
    const done: string[] = [];
    const ok = () => this.worst().freePct >= s.diskHighPct;
    const steps: [string, () => Promise<void>][] = [
      ["dangling images", () => this.d.ops.pruneDangling()],
      [
        // candidate tags of cache commits/builds that never got promoted (crash mid-way); recent ones may be in use
        "stale cache candidates",
        async () => {
          for (const i of await this.d.ops.cacheImages()) if (i.ref.includes(":candidate-") && this.now() - i.createdAt > 3_600_000) await this.d.ops.rmi(i.ref);
        },
      ],
      [
        "stopped runner containers",
        async () => {
          const names = (await this.d.ops.stoppedRunners()).filter((n) => n.startsWith("ghaar-"));
          if (names.length) await this.d.ops.rm(names);
        },
      ],
      ...(s.diskPruneBuildCache ? ([["build cache", () => this.d.ops.pruneBuildCache()]] as [string, () => Promise<void>][]) : []),
    ];
    for (const [name, run] of steps) {
      if (ok()) break;
      await this.safely(name, run);
      done.push(name);
    }
    if (!ok()) {
      // oldest committed cache images first, one at a time, skipping anything a runner uses
      const inUse = this.d.inUse();
      const images = (await this.d.ops.cacheImages()).filter((i) => !inUse.has(i.ref) && !i.ref.includes(":candidate-")).sort((a, b) => a.createdAt - b.createdAt);
      for (const img of images) {
        if (ok()) break;
        await this.safely(`cache image ${img.ref}`, () => this.d.ops.rmi(img.ref));
        done.push(`cache image ${img.ref}`);
      }
    }
    const freed = Math.max(0, this.worst().free - before.free);
    this.last = { at: this.now(), freedBytes: freed, steps: done };
    const msg = `pruned ${done.join(", ") || "nothing"}; freed ${Math.round(freed / 1024 ** 2)} MB on ${before.path} (now ${this.worst().freePct.toFixed(1)}% free)`;
    this.d.log(`[ghaar] disk: ${msg}`);
    this.d.audit(msg);
  }

  private async safely(step: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (e) {
      this.d.log(`[ghaar] error: disk prune (${step}): ${(e as Error).message}`);
    }
  }
}
