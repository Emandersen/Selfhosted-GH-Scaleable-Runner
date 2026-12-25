import { describe, expect, test } from "bun:test";
import { LagMonitor } from "../src/lag.ts";
import { Metrics } from "../src/metrics.ts";

describe("event-loop lag (#76)", () => {
  test("measures how late the timer fired; one warning per stall; worst of the last minute", () => {
    let t = 0;
    const logs: string[] = [];
    const m = new LagMonitor({ log: (l) => logs.push(l), now: () => t, intervalMs: 500, warnMs: 1000 });
    expect(m.status()).toEqual({ lagMs: 0, maxLagMs: 0 });
    t += 500;
    m.tick(); // on time
    t += 2_600;
    m.tick(); // 2.1 s late
    t += 1_700;
    m.tick(); // still stalled: no second warning
    expect(logs).toEqual(["[ghaar] event loop stalled for 2.1s: the web UI and API were unresponsive meanwhile"]);
    expect(m.status()).toEqual({ lagMs: 1200, maxLagMs: 2100 });
    t += 500;
    m.tick(); // recovered
    t += 1_600;
    m.tick(); // a new stall warns again
    expect(logs).toHaveLength(2);
    t += 61_000;
    m.tick();
    expect(m.status().maxLagMs).toBe(60_500); // the old samples aged out; only this one is left
  });

  test("start() measures from when the timer starts, not from construction (no fake startup stall)", () => {
    let t = 0;
    const logs: string[] = [];
    const m = new LagMonitor({ log: (l) => logs.push(l), now: () => t, intervalMs: 500 });
    t = 22_000; // a long startup between construction and start()
    const timer = m.start();
    clearInterval(timer);
    t += 500;
    m.tick();
    expect(logs).toEqual([]);
    expect(m.status().maxLagMs).toBe(0);
  });

  test("defaults: performance.now, 500 ms interval, 1 s threshold; metrics gauge", () => {
    const m = new LagMonitor({ log: () => {} });
    expect(m.intervalMs).toBe(500);
    m.tick();
    expect(m.status().lagMs).toBeGreaterThanOrEqual(0);
    const text = new Metrics().render({ runners: { active: 0, standby: 0 }, capacityMax: 1, jobsByStatus: {}, github: { requests: 0, notModified: 0, rateRemaining: null }, loop: { lagMs: 1500, maxLagMs: 3000 } });
    expect(text).toContain("ghaar_event_loop_lag_seconds 1.5");
    expect(text).toContain("ghaar_event_loop_lag_max_seconds 3");
  });
});
