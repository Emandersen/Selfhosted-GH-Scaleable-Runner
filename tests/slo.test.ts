import { describe, expect, test } from "bun:test";
import type { Alert } from "../src/alerts.ts";
import { parseSlo, SloMonitor, sloSetting } from "../src/slo.ts";

function setup(slo = "p95 < 60s over 15m") {
  const clock = { now: 10_000_000 };
  const waits: [number, number][] = [];
  const alerts: Alert[] = [];
  const state = { slo, pools: [{ profile: "universal", wanted: 1, ready: 1 }], saturated: false };
  const m = new SloMonitor({
    slo: () => state.slo,
    waits: () => waits,
    pools: () => state.pools,
    saturated: () => state.saturated,
    alert: async (a) => void alerts.push(a),
    now: () => clock.now,
  });
  const wait = (sec: number) => waits.push([clock.now, sec]);
  const minute = async () => {
    clock.now += 60_000;
    await m.tick();
  };
  return { m, clock, waits, alerts, state, wait, minute };
}

describe("queue-wait SLO (#55)", () => {
  test("parse", () => {
    expect(parseSlo("p95 < 60s over 15m")).toEqual({ percentile: 95, maxSec: 60, windowMin: 15 });
    expect(parseSlo(" P50<2m over 1h ")).toEqual({ percentile: 50, maxSec: 120, windowMin: 60 });
    expect(parseSlo("")).toBeNull();
    for (const bad of ["p95 < 60", "p10 < 60s over 15m", "p95 < 0s over 15m", "p95 < 60s over 25h", "p95 < 60s over 0m", "avg < 60s over 15m"]) expect(() => parseSlo(bad)).toThrow("queueWaitSlo");
    expect(sloSetting({ getSettings: () => ({ queueWaitSlo: "x" }) })).toBe("x");
  });

  test("breach alerts once, recovery alerts once", async () => {
    const c = setup();
    await c.minute(); // no jobs yet: nothing to judge
    for (let i = 0; i < 10; i++) c.wait(5);
    await c.minute();
    expect(c.alerts).toEqual([]);
    // slow jobs push p95 over 60s → one alert, then silence while it stays breached
    for (let i = 0; i < 5; i++) c.wait(300);
    await c.minute();
    await c.minute();
    c.wait(400);
    await c.minute();
    expect(c.alerts.map((a) => a.title)).toEqual(["Queue-wait SLO breached"]);
    expect(c.alerts[0]).toMatchObject({ severity: "error", fields: expect.arrayContaining([{ name: "target", value: "< 60s" }]) });
    expect(c.alerts[0]!.message).toContain("p95 queue wait is 300s over the last 15 min (target < 60s, 15 jobs)");
    // the slow jobs age out of the window; fast jobs keep coming → one recovery
    for (let i = 0; i < 15; i++) {
      c.wait(3);
      await c.minute();
    }
    await c.minute();
    expect(c.alerts.map((a) => a.title)).toEqual(["Queue-wait SLO breached", "Queue-wait SLO recovered"]);
    expect(c.alerts[1]).toMatchObject({ severity: "info", message: "p95 queue wait is back to 3s (target < 60s)." });
    // turning the SLO off resets it (an hour after the last breach alert, so the cooldown is over)
    c.state.slo = "";
    await c.minute();
    c.clock.now += 3_600_000;
    c.state.slo = "p95 < 60s over 15m";
    c.wait(999);
    await c.minute();
    expect(c.alerts).toHaveLength(3);
  });

  test("hovering at the target doesn't flap: recovery needs 20% headroom, re-breaches within the hour stay quiet", async () => {
    const c = setup("p95 < 60s over 15m");
    c.wait(70);
    await c.minute();
    expect(c.alerts.map((a) => a.title)).toEqual(["Queue-wait SLO breached"]);
    // just under the target (55s > 48s): still breached, no "recovered"
    c.waits.length = 0;
    c.wait(55);
    await c.minute();
    expect(c.alerts).toHaveLength(1);
    // well under: recovered once
    c.waits.length = 0;
    c.wait(40);
    await c.minute();
    expect(c.alerts.map((a) => a.title)).toEqual(["Queue-wait SLO breached", "Queue-wait SLO recovered"]);
    // breached again 10 minutes later: cooldown, no alert; so its recovery isn't announced either
    c.waits.length = 0;
    c.wait(90);
    await c.minute();
    c.waits.length = 0;
    c.wait(10);
    await c.minute();
    expect(c.alerts).toHaveLength(2);
    // an hour on, a new breach alerts again
    c.clock.now += 3_600_000;
    c.waits.length = 0;
    c.wait(90);
    await c.minute();
    expect(c.alerts.map((a) => a.title).at(-1)).toBe("Queue-wait SLO breached");
  });

  test("hint names the profile whose pool was empty", async () => {
    const c = setup();
    c.state.pools = [
      { profile: "universal", wanted: 1, ready: 0 },
      { profile: "php", wanted: 2, ready: 2 },
      { profile: "go", wanted: 1, ready: 0 },
    ];
    for (let i = 0; i < 4; i++) await c.minute(); // universal's pool empty every sample
    c.state.pools[0]!.ready = 1;
    c.state.pools[2]!.ready = 1;
    await c.minute();
    c.state.pools[0]!.ready = 0; // universal empty again: 5 of 6, go 4 of 6
    await c.minute(); // 4/5 empty
    c.wait(500);
    await c.minute();
    expect(c.alerts[0]!.message).toContain("Profile universal keeps 1 standby and the pool was empty 86% of the time; raise its MIN_STANDBY_RUNNERS.");
  });

  test("other hints: saturation, no standby at all, nothing obvious", () => {
    const c = setup();
    const sample = async (n: number) => {
      for (let i = 0; i < n; i++) await c.minute();
    };
    return (async () => {
      c.state.saturated = true;
      await sample(3);
      expect(c.m.hint()).toBe("All runner slots were busy 100% of the time; raise GLOBAL_MAX_RUNNERS, a target's max concurrency, or add a node.");
      c.state.saturated = false;
      c.state.pools = [{ profile: "universal", wanted: 0, ready: 0 }];
      c.clock.now += 20 * 60_000;
      await sample(3);
      expect(c.m.hint()).toBe("No profile keeps warm standby runners; set MIN_STANDBY_RUNNERS on the busiest profile.");
      c.state.pools = [{ profile: "universal", wanted: 1, ready: 1 }];
      expect(c.m.hint()).toContain("look fine");
    })();
  });
});
