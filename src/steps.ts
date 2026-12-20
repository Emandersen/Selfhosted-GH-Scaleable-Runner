/**
 * Step timing + slowdown detection (#40), from workflow_job.completed webhooks (their payload lists each step
 * with start/end times). A step is flagged when its median over the last week is well above its median in the
 * four weeks before.
 */
import { percentile } from "./metrics.ts";

export interface WebhookStep {
  name: string;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface StepTiming {
  repo: string;
  workflow: string;
  job: string;
  step: string;
  seconds: number;
  at: number;
}

export interface Slowdown {
  repo: string;
  workflow: string;
  job: string;
  step: string;
  /** Median seconds over the last week / the four weeks before. */
  recent: number;
  baseline: number;
  /** recent / baseline - 1, e.g. 0.4 = 40% slower */
  change: number;
  samples: number;
}

const DAY_MS = 86_400_000;
export const RECENT_DAYS = 7;
export const BASELINE_DAYS = 28;

/** Seconds per successful step; skipped/failed steps and steps without both timestamps are left out. */
export function stepDurations(steps: WebhookStep[] | undefined): { name: string; seconds: number }[] {
  return (steps ?? []).flatMap((s) => {
    if (s.conclusion !== "success" || !s.started_at || !s.completed_at) return [];
    const ms = Date.parse(s.completed_at) - Date.parse(s.started_at);
    return Number.isFinite(ms) && ms >= 0 ? [{ name: s.name, seconds: Math.round(ms / 100) / 10 }] : [];
  });
}

/**
 * Steps whose recent median is at least `threshold` slower than the baseline median and at least `minSeconds`
 * slower in absolute terms (so 1s → 2s doesn't count), with `minSamples` runs on each side. Worst first.
 */
export function slowdowns(rows: StepTiming[], now: number, threshold = 0.3, minSeconds = 10, minSamples = 3): Slowdown[] {
  const groups = new Map<string, { key: Omit<Slowdown, "recent" | "baseline" | "change" | "samples">; recent: number[]; baseline: number[] }>();
  const split = now - RECENT_DAYS * DAY_MS;
  const start = split - BASELINE_DAYS * DAY_MS;
  for (const r of rows) {
    if (r.at < start) continue;
    const id = JSON.stringify([r.repo, r.workflow, r.job, r.step]);
    const g = groups.get(id) ?? { key: { repo: r.repo, workflow: r.workflow, job: r.job, step: r.step }, recent: [], baseline: [] };
    (r.at >= split ? g.recent : g.baseline).push(r.seconds);
    groups.set(id, g);
  }
  const out: Slowdown[] = [];
  for (const g of groups.values()) {
    if (g.recent.length < minSamples || g.baseline.length < minSamples) continue;
    const recent = percentile(g.recent, 0.5)!;
    const baseline = percentile(g.baseline, 0.5)!;
    if (baseline <= 0 || recent - baseline < minSeconds || recent / baseline - 1 < threshold) continue;
    out.push({ ...g.key, recent, baseline, change: Math.round((recent / baseline - 1) * 100) / 100, samples: g.recent.length });
  }
  return out.sort((a, b) => b.change - a.change);
}
