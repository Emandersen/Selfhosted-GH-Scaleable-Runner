/**
 * Per-job resource estimation (#92): from how the same job (target + job name) used CPU and memory before, and
 * how it ended. p95 of recent peaks plus headroom; a run that hit a resource wall raises the next request.
 */
export interface JobResources {
  /** Peak CPU in cores and memory in MB, sampled from the runner container during the job. */
  peakCpu: number | null;
  peakMemMb: number | null;
  /** What the runner was given, and why (absent when no estimate applied). */
  reqCpu?: number;
  reqMemMb?: number;
  reason?: string;
}

export interface Estimate {
  cpu: number;
  memMb: number;
  reason: string;
}

export interface PastRun {
  status: string;
  exitCode: number;
  log: string;
  resources?: JobResources | null;
}

const HEADROOM = 1.25;
const BUMP = 1.5;
/** A resource failure within this many most recent runs raises the request. */
const RECENT = 3;
const MEMORY_WALL = /out of memory|OOMKilled|heap out of memory|\bKilled\b|ENOSPC|Cannot allocate memory/i;

function p95(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!;
}

/** Whether a past run ran out of memory, or out of time (CPU-starved). */
export function resourceFailure(r: PastRun): "memory" | "cpu" | null {
  if (r.exitCode === 137 || (r.status !== "succeeded" && MEMORY_WALL.test(r.log.slice(-4000)))) return "memory";
  if (r.status === "timeout") return "cpu";
  return null;
}

/** Newest first. Null until at least one run with measured peaks exists. */
export function estimate(history: PastRun[]): Estimate | null {
  const measured = history.filter((h) => h.resources?.peakCpu != null && h.resources?.peakMemMb != null);
  if (!measured.length) return null;
  let cpu = Math.max(0.5, p95(measured.map((h) => h.resources!.peakCpu!)) * HEADROOM);
  let memMb = Math.max(256, p95(measured.map((h) => h.resources!.peakMemMb!)) * HEADROOM);
  const reasons = [`p95 of ${measured.length} run(s) + ${Math.round((HEADROOM - 1) * 100)}%`];
  const recent = history.slice(0, RECENT).map(resourceFailure);
  if (recent.includes("memory")) {
    memMb *= BUMP;
    reasons.push(`memory ×${BUMP}: ran out of memory ${recent.indexOf("memory") === 0 ? "last run" : "recently"}`);
  }
  if (recent.includes("cpu")) {
    cpu *= BUMP;
    reasons.push(`CPU ×${BUMP}: timed out ${recent.indexOf("cpu") === 0 ? "last run" : "recently"}`);
  }
  return { cpu: Math.round(cpu * 10) / 10, memMb: Math.ceil(memMb / 64) * 64, reason: reasons.join("; ") };
}

/** `docker stats --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}'` → cores and MB per container. */
export function parseStats(out: string): Map<string, { cpu: number; memMb: number }> {
  const unit: Record<string, number> = { b: 1 / 1048576, kib: 1 / 1024, kb: 1 / 1024, mib: 1, mb: 1, gib: 1024, gb: 1024, tib: 1048576 };
  const m = new Map<string, { cpu: number; memMb: number }>();
  for (const line of out.split("\n").filter(Boolean)) {
    const [name, cpu, mem] = line.split("\t");
    const used = /^([\d.]+)\s*([a-zA-Z]+)/.exec(mem ?? "");
    if (!name || !used) continue;
    m.set(name, { cpu: Number.parseFloat(cpu ?? "0") / 100, memMb: Number(used[1]) * (unit[used[2]!.toLowerCase()] ?? 1) });
  }
  return m;
}
