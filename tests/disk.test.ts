import { describe, expect, test } from "bun:test";
import type { Alert } from "../src/alerts.ts";
import { auditPrune, DiskGuard, dockerDiskOps, fsSpace, type DiskOps } from "../src/disk.ts";
import { Docker } from "../src/docker.ts";
import { FakeExec, tempDir } from "./helpers.ts";

const GB = 1024 ** 3;

/** A fake disk: each prune step frees some space; calls are recorded. */
function setup(freeGb: number, gains: Record<string, number> = {}) {
  const disk = { free: freeGb * GB, total: 100 * GB };
  const calls: string[] = [];
  const gain = (k: string) => (disk.free += (gains[k] ?? 0) * GB);
  const images = [
    { ref: "ghaar-cache/new:latest", size: "2GB", createdAt: 3 },
    { ref: "ghaar-cache/old:latest", size: "2GB", createdAt: 1 },
    { ref: "ghaar-cache/busy:latest", size: "2GB", createdAt: 0 },
  ];
  const ops: DiskOps = {
    space: () => ({ ...disk }),
    pruneDangling: async () => void (calls.push("dangling"), gain("dangling")),
    stoppedRunners: async () => ["ghaar-dead1", "postgres-dev", "ghaar-dead2"],
    rm: async (names) => void (calls.push(`rm ${names.join(",")}`), gain("rm")),
    pruneBuildCache: async () => void (calls.push("builder"), gain("builder")),
    cacheImages: async () => images,
    rmi: async (ref) => void (calls.push(`rmi ${ref}`), gain(ref)),
  };
  const alerts: Alert[] = [];
  const logs: string[] = [];
  const audits: string[] = [];
  const paused: boolean[] = [];
  const settings = { diskLowPct: 15, diskHighPct: 25, diskCriticalPct: 5, diskPruneBuildCache: true };
  const g = new DiskGuard(
    { paths: ["/data", "/tmp/x"], ops, settings: () => settings, inUse: () => new Set(["ghaar-cache/busy:latest"]), pause: (p) => void paused.push(p), alert: async (a) => void alerts.push(a), log: (l) => void logs.push(l), audit: (d) => void audits.push(d) },
    () => 42,
  );
  return { g, disk, calls, alerts, logs, audits, paused, settings, ops };
}

describe("disk-pressure guard (#60)", () => {
  test("stale cache candidates (older than an hour) are pruned; fresh ones may be in use (#87)", async () => {
    const c = setup(10, { dangling: 0, rm: 0, builder: 0 });
    const imgs = (await c.ops.cacheImages()) as { ref: string; size: string; createdAt: number }[];
    imgs.push({ ref: "ghaar-cache/u:candidate-ghaar-old", size: "1GB", createdAt: 42 - 2 * 3_600_000 }, { ref: "ghaar-cache/u:candidate-prewarm", size: "1GB", createdAt: 42 - 60_000 });
    await c.g.tick();
    expect(c.calls).toContain("rmi ghaar-cache/u:candidate-ghaar-old");
    expect(c.calls).not.toContain("rmi ghaar-cache/u:candidate-prewarm");
  });

  test("prune order and stop at high watermark", async () => {
    // above the low watermark: nothing happens
    const quiet = setup(20);
    await quiet.g.tick();
    expect(quiet.calls).toEqual([]);
    // 10% free: dangling (+5) → 15%, stopped runners (+5) → 20%, build cache (+6) → 26% ≥ 25: stop
    const c = setup(10, { dangling: 5, rm: 5, builder: 6, "ghaar-cache/old:latest": 10 });
    await c.g.tick();
    expect(c.calls).toEqual(["dangling", "rm ghaar-dead1,ghaar-dead2", "builder"]);
    expect(c.audits).toEqual(["pruned dangling images, stale cache candidates, stopped runner containers, build cache; freed 16384 MB on /data (now 26.0% free)"]);
    expect(c.g.status()).toEqual({ freePct: 26, path: "/data", paused: false, lastPrune: { at: 42, freedBytes: 16 * GB, steps: ["dangling images", "stale cache candidates", "stopped runner containers", "build cache"] } });
    // not enough: oldest unused cache image goes next, one at a time
    const d = setup(10, { "ghaar-cache/old:latest": 20 });
    await d.g.tick();
    expect(d.calls).toEqual(["dangling", "rm ghaar-dead1,ghaar-dead2", "builder", "rmi ghaar-cache/old:latest"]);
    // already fine after the first step: stops there
    const e = setup(10, { dangling: 20 });
    await e.g.tick();
    expect(e.calls).toEqual(["dangling"]);
    // concurrent ticks share one check
    const f = setup(10, { dangling: 20 });
    await Promise.all([f.g.tick(), f.g.tick()]);
    expect(f.calls).toEqual(["dangling"]);
  });

  test("host-wide build cache is only pruned when opted in", async () => {
    const c = setup(10, { builder: 20, "ghaar-cache/old:latest": 20 });
    c.settings.diskPruneBuildCache = false;
    await c.g.tick();
    expect(c.calls).toEqual(["dangling", "rm ghaar-dead1,ghaar-dead2", "rmi ghaar-cache/old:latest"]);
  });

  test("in-use cache image is never pruned", async () => {
    const c = setup(1); // nothing frees space: tries everything it may
    await c.g.tick();
    expect(c.calls.filter((x) => x.startsWith("rmi"))).toEqual(["rmi ghaar-cache/old:latest", "rmi ghaar-cache/new:latest"]); // oldest first
    expect(c.calls).not.toContain("rmi ghaar-cache/busy:latest");
  });

  test("non-ghaar containers untouched", async () => {
    const c = setup(10, { rm: 20 });
    c.ops.stoppedRunners = async () => ["postgres-dev", "my-app"];
    await c.g.tick();
    expect(c.calls.some((x) => x.startsWith("rm "))).toBe(false); // nothing of ours to remove
    const d = setup(10, { builder: 20 });
    await d.g.tick();
    expect(d.calls).toContain("rm ghaar-dead1,ghaar-dead2");
    expect(d.calls.join(" ")).not.toContain("postgres-dev");
  });

  test("critical: pause + alert once; resume + alert once; failing steps are logged and skipped", async () => {
    const c = setup(3); // nothing helps → stays < 5%
    c.ops.pruneDangling = async () => {
      throw new Error("daemon busy");
    };
    await c.g.tick();
    expect(c.paused).toEqual([true]);
    expect(c.alerts.map((a) => [a.title, a.severity])).toEqual([["Disk critically full: not starting runners", "error"]]);
    expect(c.logs.some((l) => l.includes("disk prune (dangling images): daemon busy"))).toBe(true);
    await c.g.tick();
    expect(c.paused).toEqual([true]); // no repeat
    expect(c.alerts).toHaveLength(1);
    expect(c.g.status().paused).toBe(true);
    c.disk.free = 30 * GB; // someone freed space
    await c.g.tick();
    expect(c.paused).toEqual([true, false]);
    expect(c.alerts.at(-1)).toMatchObject({ title: "Disk space recovered", severity: "info" });
    // critical 0 = never pause; a filesystem reporting no size counts as fine
    const z = setup(0.5);
    z.settings.diskCriticalPct = 0;
    await z.g.tick();
    expect(z.paused).toEqual([]);
    z.ops.space = () => ({ free: 0, total: 0 });
    expect(z.g.worst().freePct).toBe(100);
  });

  test("real ops: statfs, docker commands, audit", async () => {
    const s = fsSpace(tempDir());
    expect(s.total).toBeGreaterThan(0);
    expect(s.free).toBeLessThanOrEqual(s.total);
    const exec = new FakeExec();
    exec.on((x) => (x[1] === "ps" ? { stdout: "ghaar-a\nghaar-b" } : x[1] === "image" && x[2] === "ls" ? { stdout: "" } : undefined));
    const ops = dockerDiskOps(new Docker(exec));
    await ops.pruneDangling();
    await ops.pruneBuildCache();
    expect(await ops.stoppedRunners()).toEqual(["ghaar-a", "ghaar-b"]);
    expect(await ops.cacheImages()).toEqual([]);
    expect(exec.calls).toContainEqual(["docker", "image", "prune", "-f", "--filter", "label=ghaar.managed=1"]);
    expect(exec.calls).toContainEqual(["docker", "builder", "prune", "-f"]);
    expect(exec.calls).toContainEqual(["docker", "ps", "-a", "--format", "{{.Names}}", "--filter", "name=^ghaar-", "--filter", "status=exited"]);
    expect(exec.calls).toContainEqual(["docker", "image", "ls", "--filter", "reference=ghaar-cache/*", "--format", "{{json .}}"]);
    const entries: unknown[] = [];
    auditPrune({ addAudit: (e) => void entries.push(e) }, "pruned x");
    expect(entries).toEqual([{ actor: "ghaar", action: "disk prune", status: 200, ip: "", detail: "pruned x" }]);
  });
});
