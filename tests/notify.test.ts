import { describe, expect, test } from "bun:test";
import type { Alert, Channel } from "../src/alerts.ts";
import { kindOf, Notifier, parseQuiet, parseRoutes } from "../src/notify.ts";

function setup(settings = { alertRoutes: "", alertQuietHours: "" }, at = Date.parse("2026-01-01T12:00:00Z")) {
  const sent: [string, Channel[] | undefined][] = [];
  const timers: (() => void)[] = [];
  const clock = { now: at };
  const n = new Notifier({
    settings: () => settings,
    send: async (a, ch) => (sent.push([a.title, ch]), a.title.includes("bad") ? ["slack: HTTP 500"] : []),
    now: () => clock.now,
    setTimeout: (fn) => void timers.push(fn),
  });
  return { n, sent, timers, clock, settings };
}
const alert = (title: string, severity: Alert["severity"] = "warning", target = "o/r"): Alert => ({ title, message: "m", severity, fields: [{ name: "target", value: target }] });

describe("notification routing (#88)", () => {
  test("routes parse; bad rules throw readable errors", () => {
    expect(parseRoutes("")).toEqual([]);
    expect(parseRoutes(" error = discord, ntfy ; acme/* warning = slack ; o/r = ntfy")).toEqual([
      { severity: "error", target: null, channels: ["discord", "ntfy"] },
      { severity: "warning", target: "acme/*", channels: ["slack"] },
      { severity: null, target: "o/r", channels: ["ntfy"] },
    ]);
    expect(() => parseRoutes("error = pager")).toThrow("needs channels from discord, slack, ntfy");
    expect(() => parseRoutes("error =")).toThrow("needs channels");
    expect(() => parseRoutes("error! = slack")).toThrow(`can't read "error!"`);
    expect(parseQuiet("")).toBeNull();
    expect(parseQuiet("22:00-07:30")).toEqual([1320, 450]);
    for (const bad of ["22-07", "24:00-01:00", "10:61-11:00", "10:00-25:00", "10:00-11:99"]) expect(() => parseQuiet(bad)).toThrow("alertQuietHours");
    expect(kindOf({ title: "Job failed: build", message: "" })).toBe("Job failed");
  });

  test("first matching rule picks the channels; no match = every channel; delivery errors are returned and logged", async () => {
    const c = setup({ alertRoutes: "error = discord; acme/* warning = slack; o/r = ntfy", alertQuietHours: "" });
    expect(await c.n.notify(alert("Disk low", "error"))).toEqual([]);
    await c.n.notify(alert("Job failed: x", "warning", "acme/app"));
    await c.n.notify(alert("Cleanup check: y", "info", "o/r"));
    await c.n.notify(alert("SLO bad", "info", "other/repo"));
    await c.n.notify({ title: "No target", message: "m" }); // default severity, no fields
    expect(c.sent).toEqual([["Disk low", ["discord"]], ["Job failed: x", ["slack"]], ["Cleanup check: y", ["ntfy"]], ["SLO bad", undefined], ["No target", undefined]]);
    expect(c.n.log[0]).toMatchObject({ title: "No target", severity: "warning", channels: "all" });
    expect(c.n.log.find((d) => d.title === "SLO bad")!.errors).toEqual(["slack: HTTP 500"]);
    // glob forms
    const g = setup({ alertRoutes: "*/app = slack; acme/* = ntfy; a*b*c = discord; exact/one = slack", alertQuietHours: "" });
    for (const t of ["x/app", "acme/zzz", "aXbYc", "a-b", "exact/one", "exact/two"]) await g.n.notify(alert(`T${t}`, "info", t));
    expect(g.sent.map(([, ch]) => ch)).toEqual([["slack"], ["ntfy"], ["discord"], undefined, ["slack"], undefined]);
  });

  test("same-kind alerts within the window are grouped into one summary; errors still count as worst severity", async () => {
    const c = setup();
    await c.n.notify(alert("Job failed: a"));
    await c.n.notify(alert("Job failed: b", "info"));
    await c.n.notify(alert("Job failed: c", "error"));
    await c.n.notify(alert("Disk low"));
    expect(c.sent.map(([t]) => t)).toEqual(["Job failed: a", "Disk low"]);
    expect(c.n.log.filter((d) => d.note === "grouped")).toHaveLength(2);
    await c.n.flush("Job failed");
    expect(c.sent.at(-1)![0]).toBe("Job failed: 2 more");
    expect(c.n.log[0]).toMatchObject({ severity: "error", note: "summary of 2" });
    await c.n.flush("Disk low"); // nothing held back: no summary
    await c.n.flush("never seen");
    expect(c.sent).toHaveLength(3);
    // summary severity: warning, then info
    await c.n.notify(alert("K: 1"));
    await c.n.notify(alert("K: 2", "warning"));
    await c.n.flush("K");
    expect(c.n.log[0]!.severity).toBe("warning");
    await c.n.notify(alert("I: 1", "info"));
    await c.n.notify(alert("I: 2", "info"));
    await c.n.flush("I");
    expect(c.n.log[0]!.severity).toBe("info");
    expect(c.timers.length).toBeGreaterThan(0);
  });

  test("quiet hours hold back everything but errors, also across midnight; mutes expire; errors are never muted", async () => {
    const night = setup({ alertRoutes: "", alertQuietHours: "22:00-07:00" }, Date.parse("2026-01-01T23:30:00Z"));
    await night.n.notify(alert("Job failed: x"));
    await night.n.notify(alert("Disk critical", "error"));
    expect(night.sent.map(([t]) => t)).toEqual(["Disk critical"]);
    expect(night.n.log[1]!.note).toBe("quiet hours");
    const morning = setup({ alertRoutes: "", alertQuietHours: "22:00-07:00" }, Date.parse("2026-01-01T06:30:00Z"));
    await morning.n.notify(alert("x"));
    expect(morning.sent).toEqual([]);
    const day = setup({ alertRoutes: "", alertQuietHours: "12:00-13:00" }, Date.parse("2026-01-01T12:30:00Z"));
    await day.n.notify(alert("x"));
    expect(day.sent).toEqual([]);
    const after = setup({ alertRoutes: "", alertQuietHours: "12:00-13:00" }, Date.parse("2026-01-01T14:00:00Z"));
    await after.n.notify(alert("x"));
    expect(after.sent).toHaveLength(1);
    const m = setup();
    m.n.mute("Job failed", 60);
    await m.n.notify(alert("Job failed: a"));
    await m.n.notify(alert("Job failed: b", "error"));
    expect(m.sent.map(([t]) => t)).toEqual(["Job failed: b"]);
    m.clock.now += 61 * 60_000;
    await m.n.flush("Job failed");
    await m.n.notify(alert("Job failed: c"));
    expect(m.sent.map(([t]) => t)).toContain("Job failed: c");
  });

  test("log keeps the last 100; default clock and timer", async () => {
    const c = setup();
    for (let i = 0; i < 105; i++) await c.n.notify(alert(`K${i}: x`));
    expect(c.n.log).toHaveLength(100);
    const real = new Notifier({ settings: () => ({ alertRoutes: "", alertQuietHours: "" }), send: async () => [], groupMs: 1 });
    await real.notify(alert("R: 1"));
    await real.notify(alert("R: 2"));
    await new Promise((r) => setTimeout(r, 10));
    expect(real.log[0]!.note).toBe("summary of 1");
  });
});
