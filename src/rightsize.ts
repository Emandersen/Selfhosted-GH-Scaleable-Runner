/**
 * Right-sizing recommendations (#54): per repo + job, from the measured peaks of recent runs (#92), compare
 * p95 with the profile's limits. Needs at least MIN_RUNS measured runs.
 */
import { resourceFailure, type PastRun } from "./estimate.ts";

export const MIN_RUNS = 5;

export interface Recommendation {
  target: string;
  job: string;
  profile: string;
  runs: number;
  p95Cpu: number;
  p95MemMb: number;
  kind: "undersized" | "oversized" | "set-limits";
  message: string;
}

const p95 = (v: number[]) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.ceil(0.95 * v.length) - 1)]!;
const memOf = (s: string | undefined) => {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec((s ?? "").trim());
  return m ? Number(m[1]) * ({ k: 1 / 1024, m: 1, g: 1024, "": 1 / 1048576 } as Record<string, number>)[m[2]!.toLowerCase()]! : null;
};

/** One recommendation per (target, job), newest runs first in each group. */
export function recommend(
  groups: { target: string; job: string; profile: string; limits: { cpus?: string; memory?: string }; runs: PastRun[] }[],
): Recommendation[] {
  const out: Recommendation[] = [];
  for (const g of groups) {
    const measured = g.runs.filter((r) => r.resources?.peakCpu != null && r.resources?.peakMemMb != null);
    if (measured.length < MIN_RUNS) continue;
    const cpu = Math.round(p95(measured.map((r) => r.resources!.peakCpu!)) * 100) / 100;
    const mem = Math.round(p95(measured.map((r) => r.resources!.peakMemMb!)));
    const base = { target: g.target, job: g.job, profile: g.profile, runs: measured.length, p95Cpu: cpu, p95MemMb: mem };
    const limCpu = g.limits.cpus ? Number(g.limits.cpus) : null;
    const limMem = memOf(g.limits.memory);
    const ooms = g.runs.filter((r) => resourceFailure(r) === "memory").length;
    if (ooms) {
      out.push({ ...base, kind: "undersized", message: `ran out of memory in ${ooms} of the last ${g.runs.length} runs (p95 ${(mem / 1024).toFixed(1)} GB): give it more memory, e.g. a mem-${Math.ceil((mem * 1.5) / 1024)}g label` });
    } else if ((limCpu && cpu < limCpu / 2) || (limMem && mem < limMem / 2)) {
      const parts = [limCpu && cpu < limCpu / 2 ? `CPU p95 ${cpu} of ${limCpu}` : "", limMem && mem < limMem / 2 ? `memory p95 ${(mem / 1024).toFixed(1)} of ${(limMem / 1024).toFixed(1)} GB` : ""].filter(Boolean);
      out.push({ ...base, kind: "oversized", message: `${parts.join(", ")}: profile ${g.profile} could use about half (cpus ${Math.max(0.5, Math.ceil(cpu * 1.25 * 2) / 2)}, memory ${Math.ceil((mem * 1.25) / 256) * 256}m)` });
    } else if (!limCpu && !limMem) {
      out.push({ ...base, kind: "set-limits", message: `no limits; p95 ${cpu} CPU / ${(mem / 1024).toFixed(1)} GB: a cpu-${Math.max(1, Math.ceil(cpu * 1.25))} / mem-${Math.max(1, Math.ceil((mem * 1.25) / 1024))}g label would cap it safely` });
    }
  }
  return out;
}
