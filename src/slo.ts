/**
 * Queue-wait SLO (#55): QUEUE_WAIT_SLO like "p95 < 60s over 15m". While the observed percentile over the window is
 * above the target, one alert goes out (with the likely fix); one recovery message follows when it's back under.
 * To stay quiet when the percentile hovers at the target: recovery needs RECOVER_RATIO of the target, and breach
 * alerts are at most one per cooldown (an hour, or the window if longer).
 */
import type { Alert } from "./alerts.ts";

export interface Slo {
  /** 50..99 */
  percentile: number;
  maxSec: number;
  windowMin: number;
}

/** Parses `p<N> < <n>(s|m) over <n>(m|h)`; blank = off (null). Throws a readable error otherwise. */
export function parseSlo(v: string): Slo | null {
  const s = v.trim();
  if (!s) return null;
  const m = /^p(\d{2})\s*<\s*(\d+)\s*(s|m)\s+over\s+(\d+)\s*(m|h)$/i.exec(s);
  if (!m || Number(m[1]) < 50) throw new Error('queueWaitSlo must look like "p95 < 60s over 15m" (p50–p99)');
  const maxSec = Number(m[2]) * (m[3]!.toLowerCase() === "m" ? 60 : 1);
  const windowMin = Number(m[4]) * (m[5]!.toLowerCase() === "h" ? 60 : 1);
  if (!maxSec || !windowMin || windowMin > 24 * 60) throw new Error("queueWaitSlo: wait and window must be > 0 (window ≤ 24h)");
  return { percentile: Number(m[1]), maxSec, windowMin };
}

export interface SloDeps {
  slo: () => string;
  /** Queue waits as [ms timestamp, seconds]. */
  waits: () => [number, number][];
  /** Per profile, right now: how many warm standbys it wants and has. */
  pools: () => { profile: string; wanted: number; ready: number }[];
  /** All runner slots busy right now. */
  saturated: () => boolean;
  alert: (a: Alert) => Promise<unknown>;
  now?: () => number;
}

interface Sample {
  at: number;
  empty: Set<string>;
  saturated: boolean;
}

/** The QUEUE_WAIT_SLO setting from a store (bindable, so main.ts needs no closure). */
export function sloSetting(store: { getSettings(): { queueWaitSlo: string } }): string {
  return store.getSettings().queueWaitSlo;
}

/** Recovered only once the percentile is this far under the target (hysteresis). */
const RECOVER_RATIO = 0.8;

function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

export class SloMonitor {
  private now: () => number;
  private samples: Sample[] = [];
  private breached = false;
  /** When the last breach alert went out; recoveries are only announced for breaches that were. */
  private alertedAt: number | null = null;
  private announced = false;

  constructor(private d: SloDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Call every ~30 s: samples the pools, then alerts on a breach or a recovery (once each). */
  async tick(): Promise<void> {
    const slo = parseSlo(this.d.slo());
    if (!slo) {
      this.breached = false;
      this.samples = [];
      return;
    }
    const now = this.now();
    const from = now - slo.windowMin * 60_000;
    this.samples.push({ at: now, empty: new Set(this.d.pools().filter((p) => p.wanted > 0 && p.ready === 0).map((p) => p.profile)), saturated: this.d.saturated() });
    this.samples = this.samples.filter((s) => s.at >= from);
    const waits = this.d.waits().filter(([t]) => t >= from).map(([, s]) => s);
    if (!waits.length) return;
    const observed = percentile(waits, slo.percentile);
    const label = `p${slo.percentile} queue wait`;
    if (!this.breached && observed > slo.maxSec) {
      this.breached = true;
      if (this.alertedAt !== null && now - this.alertedAt < Math.max(60, slo.windowMin) * 60_000) return;
      this.alertedAt = now;
      this.announced = true;
      await this.d.alert({
        title: "Queue-wait SLO breached",
        message: `${label} is ${Math.round(observed)}s over the last ${slo.windowMin} min (target < ${slo.maxSec}s, ${waits.length} jobs). ${this.hint()}`,
        severity: "error",
        fields: [
          { name: "observed", value: `${Math.round(observed)}s` },
          { name: "target", value: `< ${slo.maxSec}s` },
          { name: "window", value: `${slo.windowMin} min` },
        ],
      });
    } else if (this.breached && observed <= slo.maxSec * RECOVER_RATIO) {
      this.breached = false;
      if (!this.announced) return;
      this.announced = false;
      await this.d.alert({ title: "Queue-wait SLO recovered", message: `${label} is back to ${Math.round(observed)}s (target < ${slo.maxSec}s).`, severity: "info" });
    }
  }

  /** The likely fix: the profile whose warm pool was empty most often, or capacity, or nothing obvious. */
  hint(): string {
    const n = this.samples.length;
    const counts = new Map<string, number>();
    for (const s of this.samples) for (const p of s.empty) counts.set(p, (counts.get(p) ?? 0) + 1);
    const pools = this.d.pools();
    const [worst] = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (worst && worst[1] / n >= 0.25) {
      const wanted = pools.find((p) => p.profile === worst[0])?.wanted ?? 0;
      return `Profile ${worst[0]} keeps ${wanted} standby and the pool was empty ${Math.round((worst[1] / n) * 100)}% of the time; raise its MIN_STANDBY_RUNNERS.`;
    }
    const busy = this.samples.filter((s) => s.saturated).length;
    if (busy / n >= 0.25) return `All runner slots were busy ${Math.round((busy / n) * 100)}% of the time; raise GLOBAL_MAX_RUNNERS, a target's max concurrency, or add a node.`;
    if (!pools.some((p) => p.wanted > 0)) return "No profile keeps warm standby runners; set MIN_STANDBY_RUNNERS on the busiest profile.";
    return "Standby pools and capacity look fine; check image pulls and runner start-up on the Nodes tab (cold start).";
  }
}
