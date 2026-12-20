import { describe, expect, test } from "bun:test";
import { LogBus } from "../src/logs.ts";
import { currentWindow, Maintenance, parseWindows } from "../src/maintenance.ts";
import { SETTINGS, storedValue } from "../src/settings-schema.ts";

// 2026-12-20 is a Sunday.
const SUN = Date.UTC(2026, 11, 20);
const at = (dayOffset: number, hh: number, mm = 0) => SUN + dayOffset * 86_400_000 + (hh * 60 + mm) * 60_000;

describe("parseWindows", () => {
  test("days, ranges, lists, midnight crossing", () => {
    expect(parseWindows("")).toEqual([]);
    expect(parseWindows("Sun 03:00-05:00")).toEqual([{ days: [0], start: 180, minutes: 120 }]);
    expect(parseWindows("mon-fri 23:30-00:15; daily 12:00-12:05")).toEqual([
      { days: [1, 2, 3, 4, 5], start: 1410, minutes: 45 },
      { days: [0, 1, 2, 3, 4, 5, 6], start: 720, minutes: 5 },
    ]);
    expect(parseWindows("Fri-Mon 1:00-2:00")[0]!.days).toEqual([0, 1, 5, 6]);
    expect(parseWindows("Sat,Sunday 00:00-01:00; * 01:00-02:00").map((w) => w.days)).toEqual([[0, 6], [0, 1, 2, 3, 4, 5, 6]]);
  });

  test("readable errors", () => {
    expect(() => parseWindows("Sun")).toThrow('invalid maintenance window "Sun"');
    expect(() => parseWindows("Xyz 01:00-02:00")).toThrow('unknown day "Xyz"');
    expect(() => parseWindows("Su 01:00-02:00")).toThrow('unknown day "Su"');
    expect(() => parseWindows("Sun 25:00-02:00")).toThrow('invalid time "25:00"');
    expect(() => parseWindows("Sun 02:00-02:00")).toThrow("is empty");
    // the settings schema validates on save
    const def = SETTINGS.find((s) => s.key === "maintenanceWindows")!;
    expect(() => storedValue(def, "nope")).toThrow("invalid maintenance window");
    expect(storedValue(def, "Sun 03:00-05:00")).toBe("Sun 03:00-05:00");
  });
});

describe("currentWindow", () => {
  const w = parseWindows("Sun 03:00-05:00; Sat 23:00-01:00");
  test("lead time, active, after, across midnight", () => {
    expect(currentWindow(w, at(0, 2, 0), 30)).toBeNull();
    expect(currentWindow(w, at(0, 2, 30), 30)).toEqual({ phase: "upcoming", start: at(0, 3), end: at(0, 5) });
    expect(currentWindow(w, at(0, 4, 59), 30)!.phase).toBe("active");
    expect(currentWindow(w, at(0, 5), 30)).toBeNull();
    // Saturday's window runs into Sunday
    expect(currentWindow(w, at(0, 0, 30), 0)).toEqual({ phase: "active", start: at(-1, 23), end: at(0, 1) });
    // lead time reaching back into the previous day: Monday 00:10 window, 30 min lead, Sunday 23:50
    expect(currentWindow(parseWindows("Mon 00:10-00:20"), at(0, 23, 50), 30)!.phase).toBe("upcoming");
  });
});

function setup(windows: string, lead = 30) {
  let now = at(0, 2);
  const orch = {
    draining: false,
    calls: [] as string[],
    async drain() {
      this.draining = true;
      this.calls.push("drain");
    },
    resume() {
      this.draining = false;
      this.calls.push("resume");
    },
  };
  const alerts: string[] = [];
  const logs = new LogBus();
  const settings = { maintenanceWindows: windows, maintenanceLeadMinutes: lead };
  const m = new Maintenance({ orch, settings: () => settings, logs, alert: async (a) => alerts.push(a.title), now: () => now });
  return { m, orch, alerts, logs, settings, set: (t: number) => (now = t) };
}

describe("Maintenance", () => {
  test("maintenance window drains before start and resumes after end", async () => {
    const c = setup("Sun 03:00-05:00");
    await c.m.tick();
    expect(c.orch.calls).toEqual([]);
    expect(c.m.status()).toBeNull();
    c.set(at(0, 2, 31));
    await c.m.tick();
    expect(c.orch.calls).toEqual(["drain"]);
    expect(c.m.status()).toMatchObject({ phase: "upcoming", autoDrained: true });
    c.set(at(0, 4));
    await c.m.tick();
    expect(c.orch.calls).toEqual(["drain"]); // still inside: nothing new
    c.set(at(0, 5));
    await c.m.tick();
    expect(c.orch.calls).toEqual(["drain", "resume"]);
    expect(c.alerts).toEqual(["Maintenance: draining", "Maintenance: resumed"]);
    expect(c.logs.recent().at(-1)!.line).toContain("resumed");
  });

  test("a manual drain is left alone; a manual resume mid-window is respected", async () => {
    const c = setup("Sun 03:00-05:00");
    // already drained by the operator: we neither drain nor resume it
    c.orch.draining = true;
    c.set(at(0, 3));
    await c.m.tick();
    c.set(at(0, 6));
    await c.m.tick();
    expect(c.orch.calls).toEqual([]);
    // next week: auto drain, then the operator resumes mid-window
    c.orch.draining = false;
    c.set(at(7, 3));
    await c.m.tick();
    c.orch.resume();
    await c.m.tick();
    expect(c.orch.calls).toEqual(["drain", "resume"]);
    expect(c.m.status()!.autoDrained).toBe(false);
    c.set(at(7, 6));
    await c.m.tick();
    expect(c.orch.calls).toEqual(["drain", "resume"]); // nothing to resume
  });

  test("an invalid spec (e.g. from env) means no windows; start/stop manage the timer", async () => {
    const c = setup("garbage");
    c.set(at(0, 3));
    expect(c.m.state()).toBeNull();
    c.m.start();
    c.m.start();
    c.m.stop();
    c.m.stop();
    expect(c.orch.calls).toEqual([]);
    expect(new Maintenance({ orch: c.orch, settings: () => c.settings, logs: c.logs, alert: async () => {} }).state()).toBeNull();
  });
});
