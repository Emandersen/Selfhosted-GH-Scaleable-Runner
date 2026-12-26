/** In-process metrics: Prometheus text exposition plus recent queue-wait percentiles for the dashboard. */

const BUCKETS = [1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];
const DAY_MS = 24 * 3600 * 1000;

class Histogram {
  counts: number[];
  sum = 0;
  count = 0;

  constructor() {
    this.counts = BUCKETS.map(() => 0);
  }

  observe(v: number): void {
    this.sum += v;
    this.count++;
    BUCKETS.forEach((b, i) => {
      if (v <= b) this.counts[i]!++;
    });
  }

  lines(name: string): string[] {
    return [
      ...BUCKETS.map((b, i) => `${name}_bucket{le="${b}"} ${this.counts[i]}`),
      `${name}_bucket{le="+Inf"} ${this.count}`,
      `${name}_sum ${this.sum}`,
      `${name}_count ${this.count}`,
    ];
  }
}

/** p-th percentile (0..1) of a list, nearest-rank; null when empty. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

/** Shields-style flat SVG badge: grey label, coloured value. */
export function badgeSvg(label: string, value: string, color: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // ~7px per character at 11px Verdana, plus padding.
  const lw = label.length * 7 + 10;
  const vw = value.length * 7 + 10;
  const w = lw + vw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${esc(label)}: ${esc(value)}"><title>${esc(label)}: ${esc(value)}</title><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/><g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${esc(label)}</text><text x="${lw + vw / 2}" y="14">${esc(value)}</text></g></svg>`;
}

/** Badge text and colour for the current runner state. */
export function badgeState(s: { draining: boolean; active: number; max: number }): { value: string; color: string } {
  if (s.draining) return { value: "draining", color: "#9f9f9f" };
  return { value: `${s.active}/${s.max} busy`, color: s.active >= s.max ? "#fe7d37" : "#4c1" };
}

export class Metrics {
  readonly queueWait = new Histogram();
  readonly jobDuration = new Histogram();
  /** Start-latency phases (#86). */
  readonly startPhase = { queue: new Histogram(), container: new Histogram(), boot: new Histogram(), assign: new Histogram() };
  standbyHits = 0;
  coldStarts = 0;
  webhookDeliveries = 0;
  cleanupLeftovers = 0;

  /** A job left something behind that the cleanup check had to remove (#62). */
  cleanupLeftover(): void {
    this.cleanupLeftovers++;
  }
  /** (timestamp, seconds) of recent queue waits, for dashboard percentiles. */
  private waits: [number, number][] = [];

  constructor(private now: () => number = Date.now) {}

  /** Queue wait: GitHub created the job → GHAAR handed it a runner. */
  dispatched(createdAt: number | undefined, viaStandby: boolean): void {
    if (viaStandby) this.standbyHits++;
    else this.coldStarts++;
    if (createdAt === undefined || !Number.isFinite(createdAt)) return;
    const s = Math.max(0, (this.now() - createdAt) / 1000);
    this.queueWait.observe(s);
    this.waits.push([this.now(), s]);
  }

  /** Raw queue waits in the last 24h as [ms timestamp, seconds] (SLO, #55). */
  waitSamples(): [number, number][] {
    this.recentWaits();
    return [...this.waits];
  }

  recentWaits(): { p50: number | null; p95: number | null; n: number } {
    const cutoff = this.now() - DAY_MS;
    while (this.waits.length && this.waits[0]![0] < cutoff) this.waits.shift();
    const v = this.waits.map(([, s]) => s);
    return { p50: percentile(v, 0.5), p95: percentile(v, 0.95), n: v.length };
  }

  /** Prometheus text format; gauges are passed in by the caller at scrape time. */
  render(g: {
    runners: { active: number; standby: number };
    capacityMax: number;
    jobsByStatus: Record<string, number>;
    github: { requests: number; notModified: number; rateRemaining: number | null };
    /** Quota per credential (#68). */
    rateLimits?: { name: string; remaining: number | null; limit: number | null }[];
    /** Event-loop lag (#76). */
    loop?: { lagMs: number; maxLagMs: number };
  }): string {
    const out = [
      "# TYPE ghaar_runners gauge",
      `ghaar_runners{kind="active"} ${g.runners.active}`,
      `ghaar_runners{kind="standby"} ${g.runners.standby}`,
      "# TYPE ghaar_capacity_max gauge",
      `ghaar_capacity_max ${g.capacityMax}`,
      "# TYPE ghaar_jobs_total counter",
      ...Object.entries(g.jobsByStatus).map(([s, n]) => `ghaar_jobs_total{status="${s}"} ${n}`),
      "# TYPE ghaar_queue_wait_seconds histogram",
      ...this.queueWait.lines("ghaar_queue_wait_seconds"),
      "# TYPE ghaar_job_duration_seconds histogram",
      ...this.jobDuration.lines("ghaar_job_duration_seconds"),
      ...(["queue", "container", "boot", "assign"] as const).flatMap((k) => [`# TYPE ghaar_start_${k}_seconds histogram`, ...this.startPhase[k].lines(`ghaar_start_${k}_seconds`)]),
      "# TYPE ghaar_dispatch_total counter",
      `ghaar_dispatch_total{path="standby"} ${this.standbyHits}`,
      `ghaar_dispatch_total{path="cold"} ${this.coldStarts}`,
      "# TYPE ghaar_cleanup_leftovers_total counter",
      `ghaar_cleanup_leftovers_total ${this.cleanupLeftovers}`,
      "# TYPE ghaar_webhook_deliveries_total counter",
      `ghaar_webhook_deliveries_total ${this.webhookDeliveries}`,
      "# TYPE ghaar_github_requests_total counter",
      `ghaar_github_requests_total ${g.github.requests}`,
      `ghaar_github_not_modified_total ${g.github.notModified}`,
      ...(g.github.rateRemaining === null ? [] : ["# TYPE ghaar_github_rate_remaining gauge", `ghaar_github_rate_remaining ${g.github.rateRemaining}`]),
      ...(g.loop ? ["# TYPE ghaar_event_loop_lag_seconds gauge", `ghaar_event_loop_lag_seconds ${g.loop.lagMs / 1000}`, `ghaar_event_loop_lag_max_seconds ${g.loop.maxLagMs / 1000}`] : []),
      ...(g.rateLimits ?? [])
        .filter((r) => r.remaining !== null)
        .flatMap((r) => {
          const l = `credential="${r.name.replace(/[\\"\n]/g, "_")}"`;
          return [`ghaar_github_credential_rate_remaining{${l}} ${r.remaining}`, `ghaar_github_credential_rate_limit{${l}} ${r.limit}`];
        }),
    ];
    return `${out.join("\n")}\n`;
  }
}
