/** Usage report (#43): runner-minutes per target and profile, and what GitHub-hosted runners would have cost. */
import type { UsageRow } from "./db.ts";

export interface UsageTotal {
  target: string;
  jobs: number;
  minutes: number;
  /** USD at the configured GitHub-hosted price per minute. */
  hostedCost: number;
}

export interface UsageReport {
  days: number;
  pricePerMinute: number;
  totals: UsageTotal[];
  total: Omit<UsageTotal, "target">;
  rows: UsageRow[];
}

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Totals per target, biggest first. GitHub bills each job rounded up to the whole minute. */
export function summarize(rows: UsageRow[], pricePerMinute: number, days: number): UsageReport {
  const by = new Map<string, { jobs: number; seconds: number }>();
  for (const r of rows) {
    const t = by.get(r.target) ?? { jobs: 0, seconds: 0 };
    t.jobs += r.jobs;
    t.seconds += r.seconds;
    by.set(r.target, t);
  }
  const totals = [...by].map(([target, t]) => {
    const minutes = round(t.seconds / 60, 1);
    return { target, jobs: t.jobs, minutes, hostedCost: round(Math.ceil(t.seconds / 60) * pricePerMinute, 2) };
  });
  totals.sort((a, b) => b.minutes - a.minutes || a.target.localeCompare(b.target));
  const sum = (k: "jobs" | "minutes" | "hostedCost") => round(totals.reduce((s, t) => s + t[k], 0), 2);
  return { days, pricePerMinute, totals, total: { jobs: sum("jobs"), minutes: sum("minutes"), hostedCost: sum("hostedCost") }, rows };
}

/** One CSV line per day, target and profile. */
export function usageCsv(rows: UsageRow[], pricePerMinute: number): string {
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = rows.map((r) => [r.day, q(r.target), q(r.profile), r.jobs, round(r.seconds / 60, 1), round(Math.ceil(r.seconds / 60) * pricePerMinute, 2)].join(","));
  return `${["day,target,profile,jobs,minutes,hosted_cost_usd", ...lines].join("\n")}\n`;
}
