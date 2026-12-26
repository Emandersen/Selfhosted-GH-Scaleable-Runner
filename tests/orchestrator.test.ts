import { DiskGuard } from "../src/disk.ts";
import { describe, expect, test } from "bun:test";
import { Metrics } from "../src/metrics.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import type { Store } from "../src/db.ts";
import { Docker } from "../src/docker.ts";
import { GitHub } from "../src/github.ts";
import { LogBus } from "../src/logs.ts";
import { Orchestrator, profileMatches, runnerLabels, slug, startPhases } from "../src/orchestrator.ts";
import type { Target } from "../src/types.ts";
import { FakeExec, FakeFetch, flush, jsonRes, patTokens, seedRunnerDist, testConfig, testStore, until } from "./helpers.ts";

const HOOKS = new URL("../hooks", import.meta.url).pathname;

interface Ctx {
  dispatchRaw: Orchestrator["dispatch"];
  cfg: Config;
  store: Store;
  exec: FakeExec;
  fetch: FakeFetch;
  logs: LogBus;
  orch: Orchestrator;
  alerts: { title: string; message: string; fields?: { name: string; value: string }[] }[];
  target: Target;
  clock: { now: number };
}

function setup(opts: { seed?: boolean; env?: Record<string, string> } = {}): Ctx {
  const cfg = testConfig({ HOOKS_DIR: HOOKS, ...opts.env });
  if (opts.seed !== false) seedRunnerDist(cfg);
  const clock = { now: 1_700_000_000_000 };
  const store = testStore(() => clock.now);
  const exec = new FakeExec();
  const fetch = new FakeFetch().on("POST", /generate-jitconfig/, () => jsonRes({ encoded_jit_config: "ENCODED-JIT" }));
  const logs = new LogBus();
  const alerts: Ctx["alerts"] = [];
  const cred = store.createCredential("c", "ghp_x");
  const target = store.createTarget({ kind: "repo", name: "o/r", profileId: store.universalProfile().id, credentialId: cred.id, maxConcurrency: 2, minWarm: 0, enabled: true });
  const orch = new Orchestrator({
    cfg,
    store,
    docker: new Docker(exec),
    gh: new GitHub(fetch.fn, "https://api"),
    logs,
    exec,
    fetch: fetch.fn,
    alert: async (a) => alerts.push(a),
    tokens: patTokens(store),
    now: () => clock.now,
  });
  // dispatch no longer waits for container starts; most tests assert on the started runner, so wait for it here
  const raw = orch.dispatch.bind(orch);
  orch.dispatch = async (...a: Parameters<typeof raw>) => {
    const ok = await raw(...a);
    await Promise.all([...orch.runners.values()].map((r) => r.up));
    return ok;
  };
  return { cfg, store, exec, fetch, logs, orch, alerts, target, clock, dispatchRaw: raw };
}

const runs = (c: Ctx) => c.exec.find((x) => x[1] === "run" && x[2] === "-d");

describe("helpers", () => {
  test("slug / labels / matching", () => {
    expect(slug("My PHP Profile!")).toBe("my-php-profile");
    expect(slug("!!!")).toBe("profile");
    const p = { id: 1, name: "x", image: "", entrypoint: "", extraFlags: "", labels: ["gpu", "self-hosted"], autoCommitCache: true, minStandby: 0, maxJobMinutes: 60, isUniversal: false, limits: {}, isolated: false, nodeLabels: [], debugMinutes: 0, sizeCaps: {}, egressAudit: false };
    expect(runnerLabels(p)).toEqual(["self-hosted", "linux", "x64", "self-hosted-autoscale", "gpu"]);
    expect(profileMatches(p, ["self-hosted-autoscale", "GPU"])).toBe(true);
    expect(profileMatches(p, ["self-hosted-autoscale", "arm64"])).toBe(false);
  });
});

describe("Orchestrator", () => {
  test("init installs hooks, cleans orphans, boots warm standby", async () => {
    const c = setup();
    mkdirSync(join(c.cfg.hostTmpDir, "ghaar-stale", "tmp"), { recursive: true });
    mkdirSync(join(c.cfg.hostTmpDir, "keep-me"), { recursive: true });
    mkdirSync(join(c.cfg.hostTmpDir, "ghr-legacy", "tmp"), { recursive: true });
    mkdirSync(join(c.cfg.dataDir, "runners", "ghaar-old"), { recursive: true });
    const psOut: Record<string, string> = { "name=^ghaar-": "ghaar-orphan\n", "label=ghaar.parent": "sib\n", "name=^ghr-": "ghr-legacy\nsib\n", "label=ghr.parent": "" };
    c.exec.on((x) => (x[1] === "ps" ? { stdout: psOut[x.at(-1)!] ?? "" } : undefined));
    await c.orch.init();
    for (const h of ["docker-tmp-wrapper.sh", "cleanup-tmp.sh", "runner-entrypoint.sh"]) {
      expect(statSync(join(c.cfg.dataDir, "hooks", h)).mode & 0o777).toBe(0o755);
    }
    for (const d of ["toolcache", "pkg/npm", "pkg/go"]) expect(existsSync(join(c.cfg.dataDir, ".cache", d))).toBe(true);
    // legacy (pre-rename) ghr-* containers are reaped too, deduplicated
    expect(c.exec.calls).toContainEqual(["docker", "rm", "-f", "ghaar-orphan", "sib", "ghr-legacy"]);
    expect(existsSync(join(c.cfg.hostTmpDir, "ghr-legacy"))).toBe(false);
    expect(existsSync(join(c.cfg.hostTmpDir, "ghaar-stale"))).toBe(false);
    expect(existsSync(join(c.cfg.hostTmpDir, "keep-me"))).toBe(true);
    expect(existsSync(join(c.cfg.dataDir, "runners", "ghaar-old"))).toBe(false);
    expect(c.orch.counts()).toEqual({ active: 0, standby: 1, total: 1, max: 4 });
    const [r] = [...c.orch.runners.values()];
    expect(r!.ready).toBe(true);
    const tmp = join(c.cfg.hostTmpDir, r!.name, "tmp");
    expect(statSync(tmp).mode & 0o777).toBe(0o777);
    expect(c.exec.calls).toContainEqual(["chmod", "1777", tmp]);
    expect(c.exec.calls).toContainEqual(["cp", "-a", "--reflink=auto", `${c.orch.runnerDistDir}/.`, join(c.cfg.dataDir, "runners", r!.name)]);
    const run = runs(c)[0]!.join(" ");
    expect(run).toContain(`-v ${c.cfg.hostDataDir}/runners/${r!.name}:/workspace/actions-runner`);
    expect(run).toContain("catthehacker/ubuntu:full-latest");
    expect(run).not.toContain("JIT");
  });

  test("dispatch hands the job to the standby via .jit and refills the pool", async () => {
    const c = setup();
    await c.orch.init();
    const standby = [...c.orch.runners.values()][0]!;
    expect(await c.orch.dispatch(c.target)).toBe(true);
    const jit = join(c.cfg.hostTmpDir, standby.name, "tmp", ".jit");
    expect(readFileSync(jit, "utf8")).toBe("ENCODED-JIT");
    expect(statSync(jit).mode & 0o777).toBe(0o600);
    expect(existsSync(`${jit}.part`)).toBe(false);
    expect(standby).toMatchObject({ kind: "active", target: "o/r", targetId: c.target.id, assignedAt: c.clock.now });
    const body = JSON.parse(c.fetch.calls[0]!.init.body as string);
    expect(body.name).toBe(standby.name);
    expect(body.labels).toContain("self-hosted-autoscale");
    await until(() => c.orch.counts().standby === 1);
    expect(c.orch.counts()).toMatchObject({ active: 1, standby: 1 });
  });

  test("burst: no standby -> fresh runner with .jit written before docker run", async () => {
    const c = setup();
    c.store.updateProfile(c.store.universalProfile().id, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.init();
    expect(c.orch.counts().total).toBe(0);
    let jitAtRun = "";
    c.exec.on((x) => {
      if (x[1] === "run" && x[2] === "-d") {
        const name = x[x.indexOf("--name") + 1]!;
        jitAtRun = readFileSync(join(c.cfg.hostTmpDir, name, "tmp", ".jit"), "utf8");
      }
      return undefined;
    });
    expect(await c.orch.dispatch(c.target)).toBe(true);
    expect(jitAtRun).toBe("ENCODED-JIT");
    expect(c.orch.counts()).toMatchObject({ active: 1, standby: 0 });
    expect(runs(c)[0]!.join(" ")).toContain("ghaar.kind=active");
  });

  test("dispatch refuses when draining, missing creds, at caps", async () => {
    const c = setup();
    c.store.updateSettings({ globalMaxRunners: 1 });
    await c.orch.init();
    expect(await c.orch.dispatch({ ...c.target, credentialId: null })).toBe(false);
    expect(await c.orch.dispatch({ ...c.target, profileId: 999 })).toBe(false);
    expect(await c.orch.dispatch(c.target)).toBe(true); // takes the only standby
    expect(c.orch.counts()).toMatchObject({ active: 1, standby: 0, total: 1 });
    expect(await c.orch.dispatch(c.target)).toBe(false); // global max
    c.store.updateSettings({ globalMaxRunners: 4 });
    expect(await c.orch.dispatch({ ...c.target, maxConcurrency: 1 })).toBe(false); // per-target cap
    c.orch.draining = true;
    expect(await c.orch.dispatch(c.target)).toBe(false);
  });

  test("JIT mint failure returns the standby to the pool", async () => {
    const c = setup();
    await c.orch.init();
    c.fetch.on("POST", /generate-jitconfig/, () => jsonRes({ message: "nope" }, 422));
    await expect(c.orch.dispatch(c.target, 5)).rejects.toThrow("422");
    const r = [...c.orch.runners.values()][0]!;
    expect(r).toMatchObject({ kind: "standby", target: null, targetId: null, assignedAt: null, jobId: null });
    c.orch.draining = false;
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.drain();
    await until(() => c.orch.counts().total === 0);
    c.orch.draining = false;
    await expect(c.orch.dispatch(c.target)).rejects.toThrow("422"); // burst path
  });

  test("job lifecycle: logs, history, sibling reaping, cache commit, cleanup", async () => {
    const c = setup();
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    await until(() => c.orch.counts().standby === 1);
    let reaped = false; // the reap removes it; the cleanup check then finds nothing (#62)
    c.exec.on((x) => (x[1] === "ps" && x.includes(`label=ghaar.parent=${r.name}`) ? (reaped ? { stdout: "" } : ((reaped = true), { stdout: "leaked\n" })) : undefined));
    c.exec.log(r.name, "2024-01-01 Running job: build");
    expect(r.jobName).toBe("build");
    for (let i = 0; i < 510; i++) c.exec.log(r.name, `line ${i}`);
    expect(r.tail).toHaveLength(500);
    c.exec.log(r.name, "Job build completed with result: Succeeded");
    c.clock.now += 42_000;
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(c.exec.calls).toContainEqual(["docker", "rm", "-f", "leaked"]);
    // committed to a candidate tag, scanned for credentials, then promoted; the candidate tag is dropped
    expect(c.exec.calls).toContainEqual(["docker", "commit", r.name, `ghaar-cache/universal:candidate-${r.name}`]);
    expect(c.exec.calls).toContainEqual(["docker", "tag", `ghaar-cache/universal:candidate-${r.name}`, "ghaar-cache/universal:latest"]);
    expect(c.exec.calls).toContainEqual(["docker", "rmi", "-f", `ghaar-cache/universal:candidate-${r.name}`]);
    expect(c.exec.killed).toContain(r.name);
    expect(existsSync(join(c.cfg.hostTmpDir, r.name))).toBe(false);
    expect(existsSync(join(c.cfg.dataDir, "runners", r.name))).toBe(false);
    expect(c.orch.runners.has(r.name)).toBe(false);
    const [job] = c.store.listJobs();
    expect(job).toMatchObject({ target: "o/r", jobName: "build", profile: "universal", runner: r.name, durationSec: 42, status: "succeeded", exitCode: 0 });
    expect(c.store.getJob(job!.id)!.log).toContain("completed with result: Succeeded");
    expect(c.alerts).toEqual([]);
    expect(c.logs.recent(r.name).some((l) => l.line.includes("✔ succeeded"))).toBe(true);
  });

  test("failed job alerts, no commit; booting from a valid cache image skips commit", async () => {
    const c = setup();
    c.exec.on((x) => (x[1] === "image" && x[2] === "inspect" ? { stdout: new Date(c.clock.now - 86_400_000).toISOString() } : undefined));
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    expect(r.fromCache).toBe(true);
    expect(runs(c)[0]).toContain("ghaar-cache/universal:latest");
    await c.orch.dispatch(c.target);
    c.exec.log(r.name, "Job x completed with result: Failed");
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(c.store.listJobs()[0]!.status).toBe("failed");
    expect(c.alerts[0]!.title).toBe("Job failed: (unknown)");
    expect(c.exec.find((x) => x[1] === "commit")).toHaveLength(0);
  });

  test("cache commit is skipped if another runner already committed (mutex + recheck) and errors are recorded", async () => {
    const c = setup();
    let created: string | null = null;
    c.exec.on((x) => (x[1] === "image" && x[2] === "inspect" ? (created ? { stdout: created } : { code: 1 }) : undefined));
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 2 });
    await c.orch.init();
    const [a, b] = [...c.orch.runners.values()];
    await c.orch.dispatch(c.target);
    await c.orch.dispatch(c.target);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    c.exec.on((x) => (x[1] === "commit" ? gate.then(() => ({ code: 0 })) : undefined));
    a!.result = b!.result = "Succeeded";
    c.exec.exit(a!.name, 0);
    await until(() => c.exec.find((x) => x[1] === "commit").length === 1);
    c.exec.exit(b!.name, 0); // lock held -> skipped
    await b!.exited;
    release();
    await a!.exited;
    expect(c.exec.find((x) => x[1] === "commit")).toHaveLength(1);
    // recheck: image now valid -> skip
    created = new Date(c.clock.now).toISOString();
    await until(() => c.orch.counts().standby === 2);
    const fresh = [...c.orch.runners.values()].find((r) => r.kind === "standby")!;
    await c.orch.dispatch(c.target);
    fresh.result = "Succeeded";
    c.exec.exit(fresh.name, 0);
    await fresh.exited;
    expect(c.exec.find((x) => x[1] === "commit")).toHaveLength(1);
    // commit failure is recorded, not thrown
    created = null;
    const next = [...c.orch.runners.values()].find((r) => r.kind === "standby")!;
    await c.orch.dispatch(c.target);
    c.exec.handlers.unshift((x) => (x[1] === "commit" ? { code: 1, stderr: "disk full" } : undefined));
    next.result = "Succeeded";
    c.exec.exit(next.name, 0);
    await next.exited;
    expect(c.orch.lastError).toContain("cache commit failed");
  });

  test("cache disabled with TTL 0 or autoCommitCache off", async () => {
    const c = setup();
    c.store.updateSettings({ cacheTtlDays: 0 });
    expect(await c.orch.cacheValid("x")).toBe(false);
    const p = c.store.createProfile({ name: "Custom", image: "my/img", entrypoint: "", extraFlags: "", labels: [], autoCommitCache: false, minStandby: 0, maxJobMinutes: 5 });
    expect(await c.orch.resolveImage(p)).toEqual({ image: "my/img", fromCache: false });
    expect(c.orch.cacheRef(p)).toBe("ghaar-cache/custom:latest");
  });

  test("watchdog kills jobs over MAX_JOB_MINUTES and records timeout", async () => {
    const c = setup();
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    await c.orch.checkWatchdog();
    expect(r.timedOut).toBe(false);
    c.clock.now += 61 * 60_000;
    await c.orch.checkWatchdog();
    expect(r.timedOut).toBe(true);
    await r.exited;
    await c.orch.checkWatchdog(); // already gone / already timed out
    expect(c.store.listJobs()[0]!.status).toBe("timeout");
    expect(c.alerts[0]!.title).toContain("timeout");
    expect(c.exec.find((x) => x[1] === "commit")).toHaveLength(0);
  });

  test("watchdog falls back to config default when profile was deleted", async () => {
    const c = setup();
    const p = c.store.createProfile({ name: "tmp", image: "", entrypoint: "", extraFlags: "", labels: [], autoCommitCache: true, minStandby: 0, maxJobMinutes: 1 });
    await c.orch.init();
    const t = c.store.createTarget({ ...c.target, name: "o/x", profileId: p.id });
    expect(await c.orch.dispatch(t)).toBe(true);
    const r = [...c.orch.runners.values()].find((x) => x.profileId === p.id)!;
    c.store.deleteTarget(t.id);
    c.store.deleteProfile(p.id);
    c.clock.now += 2 * 60_000;
    await c.orch.checkWatchdog();
    expect(r.timedOut).toBe(false);
    c.clock.now += 60 * 60_000;
    await c.orch.checkWatchdog();
    expect(r.timedOut).toBe(true);
  });

  test("exit 0 without a Succeeded result never commits the cache", async () => {
    const c = setup();
    c.exec.on((x) => (x[1] === "image" && x[2] === "inspect" ? { code: 1 } : undefined));
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    c.exec.log(r.name, "2024-01-01 Running job: build");
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(c.exec.find((x) => x[1] === "commit")).toHaveLength(0);
  });

  test("runner that dies before picking up its job is recorded as failed and reports the job as lost", async () => {
    const c = setup();
    const lost: number[] = [];
    c.orch.onJobLost((id) => lost.push(id));
    await c.orch.init();
    const standby = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target, 4242);
    expect(standby.jobId).toBe(4242);
    c.exec.log(standby.name, "Process terminated. Couldn't find a valid ICU package");
    c.exec.exit(standby.name, 0);
    await standby.exited;
    expect(lost).toEqual([4242]);
    expect(c.store.listJobs()[0]!.status).toBe("failed");
    expect(c.logs.recent(standby.name).some((l) => l.line.includes("✖ failed"))).toBe(true);
    // burst path (no standby) carries the job id too; a runner that did run its job is not "lost"
    await until(() => c.orch.counts().standby === 1);
    const next = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target, 7);
    c.exec.log(next.name, "2024-01-01 Running job: build");
    c.exec.exit(next.name, 1);
    await next.exited;
    expect(lost).toEqual([4242]);
    // no job id (manual) -> nothing reported
    await until(() => c.orch.counts().standby === 1);
    const manual = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    c.exec.exit(manual.name, 0);
    await manual.exited;
    expect(lost).toEqual([4242]);
  });

  test("fires onJobReleased with the dispatched job id when an active runner exits after running a (possibly different) job (#69)", async () => {
    const c = setup();
    const released: number[] = [];
    c.orch.onJobReleased((id) => released.push(id));
    await c.orch.init();
    const standby = [...c.orch.runners.values()][0]!;
    // standby exiting on its own: no job id, nothing released
    c.exec.exit(standby.name, 0);
    await standby.exited;
    expect(released).toEqual([]);
    await until(() => c.orch.counts().standby === 1);
    await c.orch.dispatch(c.target, 11);
    const r = [...c.orch.runners.values()].find((x) => x.jobId === 11)!;
    c.exec.log(r.name, "2024-01-01 Running job: some-other-job");
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(released).toEqual([11]);
    // never ran a job: that is "lost", not "released"
    await until(() => c.orch.counts().standby === 1);
    await c.orch.dispatch(c.target, 12);
    const dead = [...c.orch.runners.values()].find((x) => x.jobId === 12)!;
    c.exec.exit(dead.name, 0);
    await dead.exited;
    expect(released).toEqual([11]);
    // manual dispatch without a job id: nothing to release
    await until(() => c.orch.counts().standby === 1);
    await c.orch.dispatch(c.target);
    const manual = [...c.orch.runners.values()].find((x) => x.kind === "active")!;
    c.exec.log(manual.name, "2024-01-01 Running job: x");
    c.exec.exit(manual.name, 0);
    await manual.exited;
    expect(released).toEqual([11]);
  });

  test("failed job container kept for N minutes when debug enabled, then reaped (#20)", async () => {
    const c = setup();
    const kept: [string, number, string, string][] = [];
    let accept = true;
    (c.orch as any).d.debug = { keep: async (...a: [string, number, string, string]) => (kept.push(a), accept ? { id: "x" } : null) };
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0, debugMinutes: 10 });
    await c.orch.init();
    const run = async (jobId: number, result: string | null, code: number) => {
      await c.orch.dispatch(c.target, jobId);
      const r = [...c.orch.runners.values()].find((x) => x.jobId === jobId)!;
      c.exec.log(r.name, "2024-01-01 Running job: build");
      if (result) c.exec.log(r.name, `2024-01-01 Job build completed with result: ${result}`);
      c.exec.exit(r.name, code);
      await r.exited;
      return r.name;
    };
    const rmOf = (name: string) => c.exec.calls.some((x) => x[1] === "rm" && x.includes(name));
    // failed → handed to debug mode, container not removed
    const failed = await run(1, "Failed", 1);
    expect(kept).toEqual([[failed, 10, "o/r", "build"]]);
    expect(rmOf(failed)).toBe(false);
    expect(c.store.listJobs()[0]!.status).toBe("failed");
    // succeeded → normal cleanup
    const ok = await run(2, "Succeeded", 0);
    expect(kept).toHaveLength(1);
    expect(rmOf(ok)).toBe(true);
    // debug mode refuses (docker error) → normal cleanup
    accept = false;
    const refused = await run(3, "Failed", 1);
    expect(kept).toHaveLength(2);
    expect(rmOf(refused)).toBe(true);
    // profile with debug off → never kept
    c.store.updateProfile(p.id, { ...p, minStandby: 0, debugMinutes: 0 });
    await run(4, "Failed", 1);
    expect(kept).toHaveLength(2);
  });

  test("LAN cache: local non-isolated runners get a per-runner cache URL whose token resolves to their target (#21)", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0 });
    await c.orch.init();
    // off by default: no env, no patch
    await c.orch.dispatch(c.target, 1);
    const off = [...c.orch.runners.values()].find((r) => r.jobId === 1)!;
    expect(off.cacheToken).toBeUndefined();
    const runOf = (name: string) => c.exec.calls.find((x) => x[1] === "run" && x.includes(name))!;
    expect(runOf(off.name).some((a) => a.startsWith("ACTIONS_RESULTS_URL="))).toBe(false);
    // on: token in the URL; scope = the runner's target while it lives
    c.store.updateSettings({ localCacheUrl: "http://127.0.0.1:18080/" });
    await c.orch.dispatch(c.target, 2);
    const on = [...c.orch.runners.values()].find((r) => r.jobId === 2)!;
    expect(on.cacheToken).toMatch(/^[a-f0-9]{32}$/);
    expect(runOf(on.name)).toContain(`ACTIONS_RESULTS_URL=http://${on.cacheToken}.ghaar-cache:18080/`);
    expect(runOf(on.name).join(" ")).toContain(`--add-host ${on.cacheToken}.ghaar-cache:127.0.0.1`);
    expect(c.orch.cacheScope(on.cacheToken!)).toBe("o/r");
    expect(c.orch.cacheScope("f".repeat(32))).toBeNull();
    c.exec.exit(on.name, 0);
    await on.exited;
    expect(c.orch.cacheScope(on.cacheToken!)).toBeNull(); // gone with the runner
    // isolated profiles never get it (bridge network, untrusted code)
    const iso = c.store.createProfile({ ...p, name: "iso", labels: [], isolated: true, minStandby: 0 });
    await c.orch.dispatch(c.target, 3, iso.id);
    expect([...c.orch.runners.values()].find((r) => r.jobId === 3)!.cacheToken).toBeUndefined();
  });

  test("sized job bypasses standby with different limits (#53)", async () => {
    const c = setup();
    const jit: string[][] = [];
    c.fetch.on("POST", /generate-jitconfig/, (_u, init) => (jit.push(JSON.parse(init.body as string).labels), jsonRes({ encoded_jit_config: "J" })));
    await c.orch.init(); // one ready local standby
    const standby = [...c.orch.runners.values()][0]!;
    const t = c.store.updateTarget(c.target.id, { ...c.target, maxConcurrency: 8 })!;
    const sizedJob = ["self-hosted-autoscale", "cpu-1", "mem-1g"];
    // off: sized labels are ordinary labels → no profile offers them → not placed, standby untouched
    expect(await c.orch.dispatch(t, 1, undefined, undefined, sizedJob)).toBe(false);
    expect(c.orch.waiting.get(1)!.reason).toBe("no node offers the job's labels");
    expect(standby.kind).toBe("standby");
    expect(c.orch.nodeBusy("local")).toBe(true);
    expect(c.orch.nodeBusy("vm-1")).toBe(false);
    // no room → the VM provider (#91) may add capacity; its answer joins the waiting reason
    const asked: number[][] = [];
    (c.orch as unknown as { d: { onNoRoom: (cpu: number, mem: number) => string | null } }).d.onNoRoom = (cpu, mem) => (asked.push([cpu, mem]), asked.length === 1 ? "provisioning a VM (2 CPU / 4.0 GB)" : null);
    await c.orch.dispatch(t, 7, undefined, undefined, sizedJob);
    expect(c.orch.waiting.get(7)!.reason).toBe("no node offers the job's labels; provisioning a VM (2 CPU / 4.0 GB)");
    await c.orch.dispatch(t, 8, undefined, undefined, sizedJob);
    expect(c.orch.waiting.get(8)!.reason).toBe("no node offers the job's labels");
    expect(asked).toEqual([[2, 4096], [2, 4096]]);
    delete (c.orch as unknown as { d: { onNoRoom?: unknown } }).d.onNoRoom;
    // on: a fresh runner with --cpus/--memory, the standby stays warm, GitHub registers the size labels
    c.store.updateSettings({ sizedLabels: true });
    expect(await c.orch.dispatch(t, 2, undefined, undefined, sizedJob)).toBe(true);
    expect(standby.kind).toBe("standby");
    const sized = [...c.orch.runners.values()].find((r) => r.jobId === 2)!;
    expect(sized.name).not.toBe(standby.name);
    const run = c.exec.calls.find((x) => x[1] === "run" && x.includes(sized.name))!.join(" ");
    expect(run).toContain("--cpus 1 --memory 1g --memory-swap 1g");
    expect(jit.at(-1)).toEqual(expect.arrayContaining(["self-hosted-autoscale", "cpu-1", "mem-1g"]));
    expect(c.orch.waiting.has(2)).toBe(false);
    // an unsized job still takes the warm standby
    expect(await c.orch.dispatch(t, 3, undefined, undefined, ["self-hosted-autoscale"])).toBe(true);
    expect(standby.kind).toBe("active");
    // over the profile cap → refused, with the reason on the dashboard
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, sizeCaps: { cpus: 1, memoryGb: 1 } });
    expect(await c.orch.dispatch(t, 4, undefined, undefined, ["self-hosted-autoscale", "cpu-2"])).toBe(false);
    expect(c.orch.status().waiting.find((w) => w.jobId === 4)!.reason).toBe("cpu-2 is above this profile's cap of 1 CPUs");
    // caps never exceed the machine
    c.store.updateProfile(p.id, { ...p, sizeCaps: { cpus: 100_000, memoryGb: 100_000_000 } });
    const caps = c.orch.sizeCaps(c.store.universalProfile());
    expect(caps.cpus).toBeLessThan(100_000);
    expect(caps.memoryGb).toBeLessThan(100_000_000);
    // manual dispatch (no labels) is unaffected
    expect(await c.orch.dispatch(t)).toBe(true);
  });

  test("job alerts carry severity, fields and a GitHub link; SLO inputs: pools and saturation (#55)", async () => {
    const c = setup();
    c.store.updateProfile(c.store.universalProfile().id, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.init();
    expect(c.orch.pools()).toEqual([{ profile: "universal", wanted: 0, ready: 0 }]);
    expect(c.orch.saturated()).toBe(false);
    const fail = async (jobId: number) => {
      await c.orch.dispatch(c.target, jobId);
      const r = [...c.orch.runners.values()].find((x) => x.jobId === jobId)!;
      c.exec.log(r.name, "2024-01-01 Running job: build");
      c.exec.log(r.name, "2024-01-01 Job build completed with result: Failed");
      c.exec.exit(r.name, 1);
      await r.exited;
      return r.name;
    };
    // GitHub says which job the runner ran → direct link
    c.fetch.on("GET", /\/actions\/runs\?per_page=10$/, () => jsonRes({ workflow_runs: [{ id: 5 }] }));
    c.fetch.on("GET", /\/actions\/runs\/5\/jobs/, (u) => jsonRes({ jobs: [{ id: 777, status: "completed", runner_name: lastName }] }));
    let lastName = "";
    c.exec.on((x) => (x[1] === "run" && x.includes("-d") ? ((lastName = x[x.indexOf("--name") + 1]!), undefined) : undefined));
    await fail(1);
    const a = c.alerts.at(-1) as any;
    expect(a).toMatchObject({ title: "Job failed: build", severity: "error", links: [{ label: "Open job on GitHub", url: "https://github.com/o/r/runs/777" }] });
    expect(a.fields.map((f: any) => f.name)).toEqual(["target", "job", "runner"]);
    // GitHub can't say → the repo's Actions page
    c.fetch.on("GET", /\/actions\/runs\?per_page=10$/, () => jsonRes({}, 500));
    await fail(2);
    expect((c.alerts.at(-1) as any).links).toEqual([{ label: "GitHub Actions", url: "https://github.com/o/r/actions" }]);
    // saturated when every slot is taken
    c.store.updateSettings({ globalMaxRunners: 1 });
    await c.orch.manualSpawn(c.store.universalProfile().id);
    expect(c.orch.saturated()).toBe(true);
    expect(c.orch.pools()[0]).toMatchObject({ profile: "universal", ready: 1 });
  });

  test("critical disk pauses dispatch and alerts (#60)", async () => {
    const c = setup();
    await c.orch.init(); // one standby
    const busy = [...c.orch.runners.values()][0]!;
    expect(c.orch.inUseImages().has(busy.cacheRef)).toBe(true);
    const space = { free: 3, total: 100 };
    const noop = async () => {};
    const guard = new DiskGuard({
      paths: ["/data"],
      ops: { space: () => space, pruneDangling: noop, stoppedRunners: async () => [], rm: noop, pruneBuildCache: noop, cacheImages: async () => [], rmi: noop },
      settings: () => ({ diskLowPct: 15, diskHighPct: 25, diskCriticalPct: 5, diskPruneBuildCache: false }),
      inUse: c.orch.inUseImages.bind(c.orch),
      pause: c.orch.setDiskPaused.bind(c.orch),
      alert: c.orch["d"].alert,
      log: () => {},
      audit: () => {},
    });
    await guard.tick();
    expect(c.alerts.at(-1)!.title).toBe("Disk critically full: not starting runners");
    // the warm standby may still take a job? no: the controller is "offline" for new work, and nothing new starts
    const t = c.store.updateTarget(c.target.id, { ...c.target, maxConcurrency: 8 })!;
    expect(await c.orch.dispatch(t, 1)).toBe(false);
    expect(c.orch.waiting.get(1)!.reason).toBe("every matching node is offline (local)");
    busy.kind = "active"; // the standby gets used up elsewhere…
    const before = c.exec.calls.filter((x) => x[1] === "run").length;
    await c.orch.reconcile(); // …and is not replaced while paused
    expect(c.exec.calls.filter((x) => x[1] === "run").length).toBe(before);
    // space freed → resumes, tops the pool up again, dispatch works
    space.free = 40;
    await guard.tick();
    expect(c.alerts.at(-1)!.title).toBe("Disk space recovered");
    await until(() => c.orch.counts().standby === 1);
    expect(await c.orch.dispatch(t, 2)).toBe(true);
  });

  test("egress audit: audited runners get their own resolver, siblings the bridge gateway; helper started once (#61)", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0, egressAudit: true });
    const dir = (await import("./helpers.ts")).tempDir();
    const { EgressAudit, EgressLog } = await import("../src/egress.ts");
    const egress = new EgressAudit({ dir, hostDir: "/host/egress", log: new EgressLog(`${dir}/db`), owner: c.orch.egressOwner.bind(c.orch), siblingOwner: async () => null, onNew: () => {} });
    (c.orch as any).d.egress = egress;
    let helperUp = false;
    c.exec.on((x) => (x[1] === "network" ? { stdout: "172.17.0.1" } : x[1] === "ps" && x.join(" ").includes("ghaar_egress_dns") ? { stdout: helperUp ? "ghaar_egress_dns" : "" } : x[1] === "run" && x.includes("ghaar_egress_dns") ? ((helperUp = true), { stdout: "id" }) : undefined));
    await c.orch.init();
    const t = c.store.updateTarget(c.target.id, { ...c.target, maxConcurrency: 8 })!;
    await c.orch.dispatch(t, 1);
    await c.orch.dispatch(t, 2);
    const r1 = [...c.orch.runners.values()].find((r) => r.jobId === 1)!;
    const run = c.exec.calls.find((x) => x[1] === "run" && x.includes(r1.name))!.join(" ");
    expect(run).toContain(`-v /host/egress/resolv/${r1.name}.conf:/etc/resolv.conf:ro`);
    expect(run).toContain("GHAAR_SIBLING_DNS=172.17.0.1");
    const helper = c.exec.calls.filter((x) => x[1] === "run" && x.includes("ghaar_egress_dns"));
    expect(helper).toHaveLength(1); // started once, reused
    expect(helper[0]!.join(" ")).toContain("--network host");
    expect(egress.audited()).toBe(2);
    expect(c.orch.egressOwner(r1.name)).toBeNull(); // no job running yet
    c.exec.log(r1.name, "2024-01-01 Running job: build");
    expect(c.orch.egressOwner(r1.name)).toEqual({ repo: "o/r", job: "build" });
    c.exec.exit(r1.name, 0);
    await r1.exited;
    expect(egress.audited()).toBe(1);
    // isolated profiles aren't audited (bridge network, no host resolver)
    const iso = c.store.createProfile({ ...p, name: "iso", labels: [], isolated: true, egressAudit: true });
    await c.orch.dispatch(t, 3, iso.id);
    expect(egress.audited()).toBe(1);
    // a failing runner start releases its address
    c.exec.on((x) => (x[1] === "run" && x.includes("-d") && !x.includes("ghaar_egress_dns") ? { code: 1, stderr: "no space" } : undefined));
    expect(await c.orch.dispatch(t, 4)).toBe(true); // the start fails in the background
    await until(() => (c.orch.lastError ?? "").includes("runner start"));
    expect(egress.audited()).toBe(1);
  });

  test("egress audit: siblings keep their own DNS when the gateway resolver is unreachable (#61)", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0, egressAudit: true });
    const dir = (await import("./helpers.ts")).tempDir();
    const { EgressAudit, EgressLog } = await import("../src/egress.ts");
    const egress = new EgressAudit({ dir, hostDir: "/h", log: new EgressLog(`${dir}/db`), owner: () => null, siblingOwner: async () => null, onNew: () => {} });
    (c.orch as any).d.egress = egress;
    c.exec.on((x) => (x[1] === "network" ? { stdout: "172.17.0.1" } : x.includes("getent") ? { code: 1, stderr: "timeout" } : undefined));
    await c.orch.init();
    await c.orch.dispatch(c.target, 1);
    const r = [...c.orch.runners.values()].find((x) => x.jobId === 1)!;
    const run = c.exec.calls.find((x) => x[1] === "run" && x.includes(r.name))!.join(" ");
    expect(run).toContain("/etc/resolv.conf:ro"); // the runner itself is still audited
    expect(run).not.toContain("GHAAR_SIBLING_DNS");
    expect(c.exec.calls.find((x) => x.includes("getent"))!.join(" ")).toContain("--dns 172.17.0.1");
    expect(c.logs.recent().some((l) => l.line.includes("sibling-container lookups are not audited"))).toBe(true);
    expect(JSON.parse((await Bun.file(`${dir}/map.json`).text())).siblingDns).toBeNull();
  });

  test("cleanup check: leftovers removed, recorded on the job, counted and alerted; credential diff refuses the cache commit (#62)", async () => {
    const c = setup();
    const metrics = new Metrics(() => c.clock.now);
    (c.orch as any).d.metrics = metrics;
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0, autoCommitCache: true });
    await c.orch.init();
    let leftNet = true;
    c.exec.on((x) => {
      const s = x.join(" ");
      if (x[1] === "network" && x[2] === "ls") return { stdout: leftNet ? "github_network_1" : "" };
      if (x[1] === "volume" && x[2] === "ls") return { stdout: leftNet ? "cachevol" : "" };
      // credential scan: the base image ships /etc/ssl/config.json-like noise; the job added a docker login
      if (x[1] === "inspect" && x[2] === "-f") return { stdout: "catthehacker/ubuntu:full-latest" };
      if (x[1] === "run" && x.includes("none")) return { stdout: x.includes("catthehacker/ubuntu:full-latest") ? "/home/runner/.docker/config.json\n" : "/home/runner/.docker/config.json\n/root/.docker/config.json\n/usr/local/x\n" };
      if (x[1] === "image" && x[2] === "inspect") return { code: 1 }; // no cache image yet
      return s.includes("network rm") || s.includes("volume rm") ? { stdout: "" } : undefined;
    });
    await c.orch.dispatch(c.target, 1);
    const r = [...c.orch.runners.values()].find((x) => x.jobId === 1)!;
    c.exec.log(r.name, "2024-01-01 Running job: build");
    c.exec.log(r.name, "2024-01-01 Job build completed with result: Succeeded");
    c.exec.exit(r.name, 0);
    await r.exited;
    const job = c.store.listJobs()[0]!;
    expect(job.cleanup).toEqual({ ok: false, leftover: { containers: 0, networks: 1, volumes: 1, dirs: 0 }, errors: [], commitRefused: ["/root/.docker/config.json"] });
    expect(c.exec.calls.some((x) => x.join(" ") === "docker network rm github_network_1")).toBe(true);
    expect(c.exec.calls.some((x) => x.join(" ") === "docker volume rm -f cachevol")).toBe(true);
    expect(c.exec.calls.some((x) => x[1] === "tag")).toBe(false); // refused: candidate never promoted
    // both scans run as root: as the image's USER, find would skip homes it can't read and the two would differ
    for (const scan of c.exec.find((x) => x[1] === "run" && x.includes("none"))) expect(scan.slice(2, 8)).toEqual(["--rm", "--network", "none", "--user", "0:0", "--entrypoint"]);
    expect(c.exec.calls.some((x) => x[1] === "rmi" && x[3]!.includes(":candidate-"))).toBe(true);
    expect(c.alerts.at(-1)).toMatchObject({ title: "Cleanup check: build", message: expect.stringContaining("left behind 1 networks, 1 volumes (removed); cache not saved: credential files /root/.docker/config.json") });
    expect(metrics.render({ runners: { active: 0, standby: 0 }, capacityMax: 1, jobsByStatus: {}, github: { requests: 0, notModified: 0, rateRemaining: null } })).toContain("ghaar_cleanup_leftovers_total 1");
    // a clean job records ok and alerts nothing
    leftNet = false;
    c.exec.on((x) => (x[1] === "run" && x.includes("none") ? { stdout: "" } : undefined));
    const before = c.alerts.length;
    await c.orch.dispatch(c.target, 2);
    const r2 = [...c.orch.runners.values()].find((x) => x.jobId === 2)!;
    c.exec.log(r2.name, "2024-01-01 Running job: test");
    c.exec.exit(r2.name, 1);
    await r2.exited;
    expect(c.store.listJobs()[0]!.cleanup).toEqual({ ok: true, leftover: { containers: 0, networks: 0, volumes: 0, dirs: 0 }, errors: [] });
    expect(c.alerts.slice(before).map((a) => a.title)).toEqual(["Job failed: test"]);
  });

  test("burst runner gets the job id", async () => {
    const c = setup();
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.init();
    await c.orch.dispatch(c.target, 99);
    const burst = [...c.orch.runners.values()][0]!;
    expect(burst.kind).toBe("active");
    expect(burst.jobId).toBe(99);
  });  test("OOM-kill or signal mid-job → status infra, alert, and the job the runner ran is re-run once completed (#18)", async () => {
    const c = setup();
    c.orch.rerunDelayMs = 1;
    let status = "in_progress";
    const reruns: string[] = [];
    c.fetch
      .on("GET", /\/actions\/runs\?per_page=10$/, () => jsonRes({ workflow_runs: [{ id: 7 }] }))
      .on("GET", /\/runs\/7\/jobs/, () => jsonRes({ jobs: [{ id: 70, status, runner_name: r.name }] }))
      .on("POST", /\/jobs\/70\/rerun$/, (u) => (reruns.push(u), new Response(null, { status: 201 })));
    c.exec.on((x) => (x[1] === "inspect" && x.includes("{{.State.OOMKilled}}") ? { stdout: "true\n" } : undefined));
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target, 1);
    c.exec.log(r.name, "2024-01-01 Running job: build");
    setTimeout(() => (status = "completed"), 15);
    c.exec.exit(r.name, 137);
    await r.exited;
    expect(c.store.listJobs()[0]!.status).toBe("infra");
    expect(c.alerts.map((a) => a.title)).toContain("Job hit an infrastructure failure: build");
    expect(c.alerts.at(-1)!.message).toContain("OOM-killed");
    await until(() => reruns.length === 1);
    expect(c.logs.recent().some((l) => l.line.includes("re-ran o/r job 70 after an infrastructure failure"))).toBe(true);
  });

  test("infra classification: signal without OOM; not for timeouts, kills, completed results or no job; re-run gives up / logs errors", async () => {
    const c = setup();
    const base = { timedOut: false, cancelled: false, result: null, jobName: "b" } as any;
    expect(c.orch.jobStatus(base, 143)).toBe("infra");
    expect(c.orch.jobStatus(base, -1)).toBe("infra");
    expect(c.orch.jobStatus(base, 1, true)).toBe("infra");
    expect(c.orch.jobStatus({ ...base, result: "Failed" }, 137, true)).toBe("failed");
    expect(c.orch.jobStatus({ ...base, timedOut: true }, 137)).toBe("timeout");
    expect(c.orch.jobStatus({ ...base, jobName: null }, 137)).toBe("failed");
    expect(c.orch.jobStatus(base, 1)).toBe("failed");
    c.orch.rerunDelayMs = 0;
    const fake = { name: "ghaar-gone", targetId: c.target.id } as any;
    c.fetch.on("GET", /\/actions\/runs\?per_page=10$/, () => jsonRes({ workflow_runs: [] }));
    await c.orch.rerunAfterInfraFailure(fake);
    expect(c.logs.recent().at(-1)!.line).toContain("gave up re-running the job of ghaar-gone");
    c.fetch.on("GET", /\/actions\/runs\?per_page=10$/, () => jsonRes({}, 500));
    await c.orch.rerunAfterInfraFailure(fake);
    expect(c.logs.recent().at(-1)!.line).toContain("re-run after infrastructure failure failed");
    await c.orch.rerunAfterInfraFailure({ ...fake, targetId: 999 }); // target deleted meanwhile: nothing to do
  });

  test("re-run 403 (missing Actions: write) alerts once with the fix, not a generic error (#70)", async () => {
    const c = setup();
    c.orch.rerunDelayMs = 0;
    const lost = { name: "ghaar-lost", target: "o/r", targetId: c.target.id } as any;
    c.fetch.on("GET", /\/actions\/runs\?per_page=10$/, () => jsonRes({ workflow_runs: [{ id: 5 }] }));
    c.fetch.on("GET", /\/actions\/runs\/5\/jobs/, () => jsonRes({ jobs: [{ id: 70, status: "completed", runner_name: "ghaar-lost" }] }));
    c.fetch.on("POST", /\/actions\/jobs\/70\/rerun/, () => jsonRes({ message: "Resource not accessible by integration" }, 403));
    await c.orch.rerunAfterInfraFailure(lost);
    await c.orch.rerunAfterInfraFailure(lost);
    const denied = c.alerts.filter((a) => a.title === "Can't re-run jobs after infrastructure failures");
    expect(denied).toHaveLength(1);
    expect(denied[0]!.message).toContain("Actions: Read and write");
    expect(c.logs.recent().some((l) => l.line.includes("re-run after infrastructure failure failed"))).toBe(false);
    expect(c.logs.recent().filter((l) => l.line.includes("may not re-run jobs"))).toHaveLength(1);
  });  test("metrics: dispatch path, queue wait from created_at, job duration (#22)", async () => {
    const c = setup();
    const metrics = new Metrics(() => c.clock.now);
    (c.orch as any).d.metrics = metrics;
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target, 1, undefined, c.clock.now - 3000);
    expect(metrics.standbyHits).toBe(1);
    expect(metrics.recentWaits()).toMatchObject({ p50: 3, n: 1 });
    c.exec.log(r.name, "2024-01-01 Running job: build");
    c.exec.log(r.name, "Job build completed with result: Succeeded");
    c.clock.now += 42_000;
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(metrics.jobDuration.count).toBe(1);
    expect(metrics.jobDuration.sum).toBe(42);
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.drain();
    await until(() => c.orch.counts().total === 0);
    c.orch.draining = false;
    await c.orch.dispatch(c.target, 2);
    expect(metrics.coldStarts).toBe(1);
  });  test("jobStatus mapping", () => {
    const c = setup();
    const base = { timedOut: false, cancelled: false, result: null } as any;
    expect(c.orch.jobStatus({ ...base, timedOut: true }, 0)).toBe("timeout");
    expect(c.orch.jobStatus({ ...base, cancelled: true }, 0)).toBe("cancelled");
    expect(c.orch.jobStatus({ ...base, result: "Succeeded" }, 1)).toBe("succeeded");
    expect(c.orch.jobStatus({ ...base, result: "Canceled" }, 0)).toBe("cancelled");
    expect(c.orch.jobStatus({ ...base, result: "Failed" }, 0)).toBe("failed");
    expect(c.orch.jobStatus({ ...base, jobName: "b" }, 0)).toBe("succeeded");
    expect(c.orch.jobStatus({ ...base, jobName: "b" }, 2)).toBe("failed");
    // never picked up a job (crashed at boot): failed even on exit 0
    expect(c.orch.jobStatus({ ...base, jobName: null }, 0)).toBe("failed");
  });

  test("crash-loop breaker: runners dying before any job pause their profile with a single alert", async () => {
    const c = setup();
    await c.orch.init();
    const standby = async () => {
      await until(() => [...c.orch.runners.values()].some((r) => r.kind === "standby" && r.ready));
      return [...c.orch.runners.values()].find((r) => r.kind === "standby" && r.ready)!;
    };
    const crash = async (line: string) => {
      const r = await standby();
      r.tail.push(line);
      c.exec.exit(r.name, 1);
      await r.exited;
    };
    // two crashes, then a runner that actually starts a job: the count resets
    await crash("boom 0");
    await crash("boom 1");
    const ok = await standby();
    c.orch.onLog(ok, "Running job: build");
    ok.result = "Succeeded";
    c.exec.exit(ok.name, 0);
    await ok.exited;
    expect(c.orch.crashPaused.size).toBe(0);
    // three in a row trip it: one alert carrying the last output, no per-job spam
    await crash("boom 2");
    await crash("boom 3");
    await crash("permission denied: /tmp/.jit");
    expect(c.orch.crashPaused.has(1)).toBe(true);
    expect(c.alerts.map((a) => a.title)).toEqual(["Runners keep failing at startup: universal"]);
    expect(c.alerts[0]!.fields![0]!.value).toContain("permission denied: /tmp/.jit");
    expect(c.orch.lastError).toContain("spawning paused");
    // paused: no standby refill, dispatch refuses and says why
    await c.orch.reconcile();
    expect(c.orch.counts().standby).toBe(0);
    expect(await c.orch.dispatch(c.target, 42)).toBe(false);
    expect(c.orch.status().waiting).toMatchObject([{ jobId: 42, reason: "profile universal paused: its runners keep failing at startup" }]);
    expect(await c.orch.dispatch(c.target)).toBe(false);
    // resume (drain's resume button, or saving the profile) lifts it
    c.orch.resume();
    expect(c.orch.crashPaused.size).toBe(0);
    await until(() => c.orch.counts().standby === 1);
  });

  test("a runner with no tail still produces a readable breaker alert", async () => {
    const c = setup();
    await c.orch.init();
    for (let i = 0; i < 3; i++) {
      await until(() => [...c.orch.runners.values()].some((r) => r.kind === "standby" && r.ready));
      const r = [...c.orch.runners.values()].find((x) => x.kind === "standby" && x.ready)!;
      c.exec.exit(r.name, 1);
      await r.exited;
    }
    expect(c.alerts[0]!.fields![0]!.value).toBe("(none)");
    c.orch.resumeProfile(1);
    expect(c.orch.crashPaused.size).toBe(0);
  });

  test("a finished job's checked-out workflow files reach onWorkflows before the workspace is wiped (#79)", async () => {
    const c = setup();
    await c.orch.init();
    const seen: [number, string[]][] = [];
    c.orch.onWorkflows((id, texts) => seen.push([id, texts]));
    await c.orch.dispatch(c.target);
    const r = [...c.orch.runners.values()].find((x) => x.kind === "active")!;
    const repo = join(c.cfg.dataDir, "runners", r.name, "_work", "app", "app", ".github");
    mkdirSync(join(repo, "workflows"), { recursive: true });
    mkdirSync(join(repo, "actions", "build-env"), { recursive: true });
    writeFileSync(join(repo, "workflows", "ci.yml"), "ci");
    writeFileSync(join(repo, "workflows", "notes.txt"), "no");
    writeFileSync(join(repo, "actions", "build-env", "action.yaml"), "composite");
    c.orch.onLog(r, "Running job: build");
    r.result = "Succeeded";
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe(c.target.id);
    expect(seen[0]![1].sort()).toEqual(["ci", "composite"]);
    // a standby (no job) never reports workflows
    const s = [...c.orch.runners.values()].find((x) => x.kind === "standby");
    if (s) {
      c.exec.exit(s.name, 1);
      await s.exited;
    }
    expect(seen).toHaveLength(1);
  });

  test("dispatch doesn't wait for the container to start; a failed start hands the job back (perf)", async () => {
    const c = setup();
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    c.store.updateTarget(c.target.id, { ...c.target, maxConcurrency: 10 });
    c.target = c.store.getTarget(c.target.id)!;
    await c.orch.init();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.exec.on((x) => (x[1] === "run" && x[2] === "-d" ? gate.then(() => ({ stdout: "id" })) : undefined));
    expect(await c.dispatchRaw(c.target, 1)).toBe(true); // returned while docker run is still pending
    expect(await c.dispatchRaw(c.target, 2)).toBe(true);
    expect([...c.orch.runners.values()].filter((r) => r.kind === "active" && !r.ready)).toHaveLength(2); // both count against capacity
    release();
    await Promise.all([...c.orch.runners.values()].map((r) => r.up));
    // a start that fails: error recorded, job handed back to the watcher
    const lost: number[] = [];
    c.orch.onJobLost((id) => lost.push(id));
    c.exec.handlers.unshift((x) => (x[1] === "run" && x[2] === "-d" ? { code: 125, stderr: "no space left" } : undefined));
    expect(await c.dispatchRaw(c.target, 3)).toBe(true);
    await until(() => lost.length === 1);
    expect(lost).toEqual([3]);
    expect(c.orch.lastError).toContain("runner start for o/r failed");
    // and without a job id (manual/burst dispatch) nothing is handed back
    expect(await c.dispatchRaw(c.target)).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    expect(lost).toEqual([3]);
  });

  test("restart adopts running runners instead of killing their jobs (#83)", async () => {
    const c = setup();
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    const tmp = (n: string) => join(c.cfg.hostTmpDir, n);
    for (const n of ["ghaar-aa11", "ghaar-bb22", "ghaar-cc33"]) mkdirSync(join(tmp(n), "tmp"), { recursive: true });
    writeFileSync(join(tmp("ghaar-aa11"), "assignment.json"), JSON.stringify({ targetId: c.target.id, jobId: 77, assignedAt: c.clock.now - 60_000 }));
    mkdirSync(join(c.cfg.dataDir, "runners", "ghaar-aa11"), { recursive: true });
    mkdirSync(tmp("ghaar-stale"), { recursive: true });
    c.exec.on((x) => {
      const s = x.join(" ");
      if (s.includes("status=running")) return { stdout: "ghaar-aa11\t1\tactive\nghaar-bb22\t1\tstandby\nghaar-cc33\t99\tstandby\nghaar-dd44\t1\tstandby\nghaar-prewarm-1\t1\t\n" };
      if (s.includes("label=ghaar.parent=ghaar-aa11")) return { stdout: "aa11-postgres" };
      if (x[1] === "ps" && s.includes("name=^ghaar-")) return { stdout: "ghaar-aa11\nghaar-bb22\nghaar-cc33\nghaar-dd44\nghaar-stale\nghaar-prewarm-1" };
      if (x[1] === "ps" && x.includes("label=ghaar.parent")) return { stdout: "aa11-postgres\nold-sibling" };
      return undefined;
    });
    await c.orch.init();
    const aa = c.orch.runners.get("ghaar-aa11")!;
    expect(aa).toMatchObject({ kind: "active", targetId: c.target.id, target: "o/r", jobId: 77, assignedAt: c.clock.now - 60_000, ready: true });
    expect(c.orch.runners.get("ghaar-bb22")).toMatchObject({ kind: "standby", targetId: null, assignedAt: null });
    // a standby claimed by an older version (no assignment file) shows it in its replayed log: never reused
    c.exec.log("ghaar-bb22", "[ghaar] JIT config received, starting runner");
    expect(c.orch.runners.get("ghaar-bb22")!.kind).toBe("active");
    expect(c.orch.runners.has("ghaar-cc33")).toBe(false); // its profile is gone
    const removed = c.exec.find((x) => x[1] === "rm").flat();
    for (const kept of ["ghaar-aa11", "ghaar-bb22", "aa11-postgres"]) expect(removed).not.toContain(kept);
    for (const gone of ["ghaar-stale", "ghaar-prewarm-1", "old-sibling", "ghaar-cc33", "ghaar-dd44"]) expect(removed).toContain(gone); // dd44: its dirs are gone
    expect(c.orch.runners.has("ghaar-dd44")).toBe(false);
    expect(existsSync(tmp("ghaar-aa11"))).toBe(true); // its workspace is kept
    expect(existsSync(tmp("ghaar-stale"))).toBe(false);
    expect(c.logs.recent("ghaar-aa11").at(-1)!.line).toBe("[ghaar] adopted after an orchestrator restart (job for o/r)");
    // its job finishes normally and is recorded from the original assignment time
    c.exec.log("ghaar-aa11", "2026-01-01 Running job: build");
    c.exec.log("ghaar-aa11", "2026-01-01 Job build completed with result: Succeeded");
    c.exec.exit("ghaar-aa11", 0);
    await aa.exited;
    expect(c.store.listJobs()[0]).toMatchObject({ jobName: "build", status: "succeeded", startedAt: c.clock.now - 60_000 });
  });

  test("a standby that can't receive its config is dropped, not retried forever", async () => {
    const c = setup();
    await c.orch.init();
    const sb = [...c.orch.runners.values()][0]!;
    rmSync(join(c.cfg.hostTmpDir, sb.name), { recursive: true, force: true }); // its tmp dir vanished
    await expect(c.orch.dispatch(c.target, 9)).rejects.toThrow("ENOENT");
    expect(sb.cancelled).toBe(true);
    expect(c.exec.calls).toContainEqual(["docker", "rm", "-f", sb.name]);
  });

  test("runners record their assignment next to them (fresh and claimed standby) for adoption (#83)", async () => {
    const c = setup();
    await c.orch.init(); // one standby
    const sb = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target, 5); // claims the standby
    expect(JSON.parse(readFileSync(join(c.cfg.hostTmpDir, sb.name, "assignment.json"), "utf8"))).toEqual({ targetId: c.target.id, jobId: 5, assignedAt: c.clock.now });
    await c.orch.dispatch(c.target, 6); // fresh runner
    const fresh = [...c.orch.runners.values()].find((r) => r.jobId === 6)!;
    expect(JSON.parse(readFileSync(join(c.cfg.hostTmpDir, fresh.name, "assignment.json"), "utf8"))).toMatchObject({ jobId: 6 });
  });

  test("resource estimation (#92): peaks sampled and recorded; the next run gets them as limits, if it fits", async () => {
    const c = setup();
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    c.store.updateTarget(c.target.id, { ...c.target, maxConcurrency: 10 });
    c.target = c.store.getTarget(c.target.id)!;
    (c.orch as any).d.hostResources = () => ({ cpu: 4, memMb: 8192 });
    await c.orch.init();
    // first run: no history → no limits; usage is sampled while it runs
    await c.orch.dispatch(c.target, 1, undefined, undefined, undefined, "build");
    const r1 = [...c.orch.runners.values()].find((r) => r.jobId === 1)!;
    expect(runs(c).at(-1)!.join(" ")).not.toContain("--memory");
    let sample = `${r1.name}\t180%\t2GiB / 8GiB`;
    c.exec.on((x) => (x[1] === "stats" ? { stdout: sample } : undefined));
    await c.orch.sampleUsage();
    sample = `${r1.name}\t90%\t2.5GiB / 8GiB`;
    await c.orch.sampleUsage();
    expect(r1.peak).toEqual({ cpu: 1.8, memMb: 2560 });
    // a sibling (e.g. a postgres service) is added to the runner's usage (#54)
    c.exec.handlers.unshift((x) => (x[1] === "ps" && x.includes(`label=ghaar.parent=${r1.name}`) ? { stdout: "pg-sib" } : undefined));
    sample = `${r1.name}\t50%\t1GiB / 8GiB\npg-sib\t200%\t2GiB / 8GiB`;
    await c.orch.sampleUsage();
    expect(r1.peak).toEqual({ cpu: 2.5, memMb: 3072 });
    c.exec.handlers.shift();
    r1.peak = { cpu: 1.8, memMb: 2560 };
    sample = "";
    await c.orch.sampleUsage(); // nothing sampled for it: peak unchanged
    expect(r1.peak).toEqual({ cpu: 1.8, memMb: 2560 });
    c.orch.onLog(r1, "Running job: build");
    r1.result = "Succeeded";
    c.exec.exit(r1.name, 0);
    await r1.exited;
    expect(c.store.listJobs()[0]!.resources).toEqual({ peakCpu: 1.8, peakMemMb: 2560 });
    // second run: estimate applied as --cpus/--memory and recorded with its reason
    await c.orch.dispatch(c.target, 2, undefined, undefined, undefined, "build");
    const r2 = [...c.orch.runners.values()].find((r) => r.jobId === 2)!;
    expect(runs(c).at(-1)!.join(" ")).toContain("--cpus 2.3 --memory 3200m");
    expect(r2.request).toMatchObject({ cpu: 2.3, memMb: 3200 });
    // a third copy doesn't fit 4 CPU × 1.5 with 2 × 2.3 requested: it waits with the reason
    await c.orch.dispatch(c.target, 3, undefined, undefined, undefined, "build");
    expect(await c.orch.dispatch(c.target, 4, undefined, undefined, undefined, "build")).toBe(false);
    expect(c.orch.status().waiting.find((w) => w.jobId === 4)!.reason).toMatch(/^needs 2.3 CPU \/ 3.1 GB, 1.4 CPU \/ \d+\.\d GB free$/);
    expect(await c.orch.dispatch(c.target, undefined, undefined, undefined, undefined, "build")).toBe(false); // no job id: no waiting entry
    r2.result = "Succeeded";
    c.exec.exit(r2.name, 0);
    await r2.exited;
    expect(c.store.listJobs()[0]!.resources).toMatchObject({ peakCpu: null, peakMemMb: null, reqCpu: 2.3, reqMemMb: 3200, reason: "p95 of 1 run(s) + 25%" });
    // no active runners: sampling does nothing; a failed stats call samples nothing
    const idle = setup();
    await idle.orch.sampleUsage();
    expect(idle.exec.find((x) => x[1] === "stats")).toHaveLength(0);
    c.exec.handlers.unshift((x) => (x[1] === "stats" ? { code: 1 } : undefined));
    await c.orch.sampleUsage();
    // the default host resources come from the machine
    expect((Orchestrator as any).prototype.noRoomFor.call({ d: {}, runners: new Map() }, { cpu: 0.1, memMb: 1, reason: "" })).toBeNull();
  });

  test("start-latency phases (#86): queued → dispatched → container → listening → running, recorded and observed", async () => {
    const c = setup();
    const metrics = new Metrics(() => c.clock.now);
    (c.orch as any).d.metrics = metrics;
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.init();
    const queued = c.clock.now - 30_000;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.exec.on((x) => (x[1] === "run" && x[2] === "-d" ? gate.then(() => ({ stdout: "id" })) : undefined));
    await c.dispatchRaw(c.target, 1, undefined, queued, undefined, "build");
    const r = [...c.orch.runners.values()].find((x) => x.jobId === 1)!;
    c.clock.now += 90_000; // the container takes 90 s to start
    release();
    await r.up;
    c.clock.now += 5_000;
    c.orch.onLog(r, "2026-01-01 Listening for Jobs");
    c.clock.now += 2_000;
    c.orch.onLog(r, "2026-01-01 Running job: build");
    r.result = "Succeeded";
    c.exec.exit(r.name, 0);
    await r.exited;
    expect(c.store.listJobs()[0]!.phases).toEqual({ queue: 30, container: 90, boot: 5, assign: 2 });
    expect(metrics.render({ runners: { active: 0, standby: 0 }, capacityMax: 1, jobsByStatus: {}, github: { requests: 0, notModified: 0, rateRemaining: null } })).toContain("ghaar_start_container_seconds_sum 90");
    // a claimed standby: no container phase to wait for; no queued time when GitHub didn't say
    const s = setup();
    await s.orch.init();
    const sb = [...s.orch.runners.values()][0]!;
    await s.orch.dispatch(s.target, 2);
    expect(sb.marks).toMatchObject({ dispatched: s.clock.now, container: s.clock.now });
    expect(startPhases(sb.marks!)).toEqual({ queue: null, container: 0, boot: null, assign: null });
  });

  test("standby crash is replaced without history", async () => {
    const c = setup();
    await c.orch.init();
    const r = [...c.orch.runners.values()][0]!;
    c.exec.exit(r.name, 1);
    await r.exited;
    await until(() => c.orch.counts().standby === 1 && !c.orch.runners.has(r.name));
    expect(c.store.listJobs()).toEqual([]);
  });

  test("spawn failure cleans up and is recorded by reconcile", async () => {
    const c = setup();
    c.exec.on((x) => (x[1] === "run" && x[2] === "-d" ? { code: 125, stderr: "no such image" } : undefined));
    await c.orch.init();
    expect(c.orch.counts().total).toBe(0);
    expect(c.orch.lastError).toContain("no such image");
    expect(c.logs.recent("orchestrator").at(-1)!.line).toContain("[ghaar] error:");
    c.exec.handlers.unshift((x) => (x[0] === "cp" ? { code: 1, stderr: "cp boom" } : undefined));
    await expect(c.orch.manualSpawn(1)).rejects.toThrow("cp boom");
  });

  test("reconcile is serialised and respects drain/stop", async () => {
    const c = setup();
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 3 });
    await c.orch.init();
    expect(c.orch.counts().standby).toBe(3);
    c.store.updateTarget(c.target.id, { ...c.target, minWarm: 1 });
    await Promise.all([c.orch.reconcile(), c.orch.reconcile(), c.orch.reconcile()]);
    expect(c.orch.counts().standby).toBe(4); // capped by global max
    expect(c.orch.desiredStandby(c.store.universalProfile())).toBe(4);
    c.orch.stopping = true;
    await c.orch.reconcile();
  });

  test("regression: reconcile requested while a pass is finishing is not lost (drain then immediate resume)", async () => {
    const c = setup();
    await c.orch.init();
    await c.orch.manualSpawn(1);
    await c.orch.drain();
    c.orch.resume(); // exits of the drained standbys are still in flight
    await until(() => c.orch.counts().standby === 1 && c.orch.runners.size === 1);
  });

  test("manual spawn", async () => {
    const c = setup();
    await expect(c.orch.manualSpawn(999)).rejects.toThrow("profile not found");
    c.store.updateSettings({ globalMaxRunners: 1 });
    await c.orch.init();
    await expect(c.orch.manualSpawn(1)).rejects.toThrow("global runner limit");
    c.store.updateSettings({ globalMaxRunners: 2 });
    const r = await c.orch.manualSpawn(1);
    expect(r.kind).toBe("standby");
  });

  test("drain removes idle standby, keeps active; resume refills", async () => {
    const c = setup();
    await c.orch.init();
    const a = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    await until(() => c.orch.counts().standby === 1);
    await c.orch.drain();
    await until(() => c.orch.counts().standby === 0);
    expect(c.orch.runners.has(a.name)).toBe(true);
    expect(c.orch.status()).toMatchObject({ draining: true, capacity: { active: 1, standby: 0 } });
    c.orch.resume();
    await until(() => c.orch.counts().standby === 1);
  });

  test("killAll cancels active jobs and reaps everything", async () => {
    const c = setup();
    await c.orch.init();
    const a = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    await until(() => c.orch.counts().standby === 1);
    c.orch.draining = true; // no refill during kill
    await c.orch.killAll();
    expect(c.orch.runners.size).toBe(0);
    expect(c.store.listJobs()[0]).toMatchObject({ runner: a.name, status: "cancelled" });
    expect(c.alerts).toEqual([]);
  });

  test("shutdown graceful waits for active jobs; force kills", async () => {
    const c = setup();
    await c.orch.init();
    const a = [...c.orch.runners.values()][0]!;
    await c.orch.dispatch(c.target);
    await until(() => c.orch.counts().standby === 1);
    let done = false;
    const p = c.orch.shutdown().then(() => (done = true));
    await until(() => c.orch.counts().standby === 0);
    await flush();
    expect(done).toBe(false);
    c.exec.exit(a.name, 0);
    await p;
    expect(c.orch.runners.size).toBe(0);

    const c2 = setup();
    await c2.orch.init();
    await c2.orch.shutdown(true);
    expect(c2.orch.runners.size).toBe(0);
  });

  test("status shape", async () => {
    const c = setup();
    await c.orch.init();
    const s = c.orch.status();
    expect(s.runners[0]).toMatchObject({ kind: "standby", profile: "universal", target: null, ready: true, fromCache: false });
    expect(s).toMatchObject({ draining: false, stopping: false, lastError: null });
  });

  test("start/stop watchdog timer", async () => {
    const c = setup();
    let calls = 0;
    c.orch.checkWatchdog = async () => {
      calls++;
    };
    c.orch.start(5);
    await until(() => calls > 0);
    c.orch.stop();
    c.orch.stop();
  });

  test("ensureRunnerDist downloads and extracts when missing", async () => {
    const c = setup({ seed: false });
    c.fetch
      .on("GET", /releases\/latest/, () => jsonRes({ tag_name: "v2.1.0", assets: [{ name: "actions-runner-linux-x64-2.1.0.tar.gz", browser_download_url: "https://dl/runner.tgz" }] }))
      .on("GET", /dl\/runner.tgz/, () => new Response("TARBALL"));
    let tarball = "";
    c.exec.on((x) => {
      if (x[0] === "tar") {
        tarball = readFileSync(x[2]!, "utf8");
        writeFileSync(join(x[4]!, "run.sh"), "");
        return { code: 0 };
      }
      return undefined;
    });
    await c.orch.ensureRunnerDist();
    expect(tarball).toBe("TARBALL");
    expect(existsSync(join(c.cfg.dataDir, ".cache", "actions-runner.tar.gz"))).toBe(false);
    expect(c.logs.recent()[0]!.line).toContain("2.1.0");
    await c.orch.ensureRunnerDist(); // now present
    expect(c.exec.find((x) => x[0] === "tar")).toHaveLength(1);
  });

  test("updateRunner swaps in a newer runner atomically; no-op when current; spawns wait for the swap (#10)", async () => {
    const c = setup(); // seeded dist without a version file (pre-tracking install)
    let tag = "v2.2.0";
    c.fetch
      .on("GET", /releases\/latest/, () => jsonRes({ tag_name: tag, assets: [{ name: `actions-runner-linux-x64-${tag.slice(1)}.tar.gz`, browser_download_url: "https://dl/r.tgz" }] }))
      .on("GET", /dl\/r\.tgz/, () => new Response("T"));
    let release!: () => void;
    let gate: Promise<void> = Promise.resolve();
    c.exec.on((x) => {
      if (x[0] !== "tar") return undefined;
      return gate.then(() => {
        writeFileSync(join(x[4]!, "run.sh"), `v${tag}`);
        return { code: 0 };
      });
    });
    expect(c.orch.runnerVersion()).toBeNull();
    expect(await c.orch.updateRunner()).toBe("2.2.0");
    expect(c.orch.runnerVersion()).toBe("2.2.0");
    expect(readFileSync(join(c.orch.runnerDistDir, "run.sh"), "utf8")).toBe("vv2.2.0");
    for (const s of [".new", ".old"]) expect(existsSync(c.orch.runnerDistDir + s)).toBe(false);
    expect(await c.orch.updateRunner()).toBeNull(); // already current
    // a spawn during an update waits for the swap before copying the dist
    tag = "v2.3.0";
    gate = new Promise<void>((r) => (release = r));
    const updating = c.orch.updateRunner();
    await until(() => c.exec.find((x) => x[0] === "tar").length === 2);
    const spawning = c.orch.manualSpawn(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.exec.find((x) => x[0] === "cp")).toHaveLength(0);
    release();
    expect(await updating).toBe("2.3.0");
    await spawning;
    expect(c.exec.find((x) => x[0] === "cp")).toHaveLength(1);
  });

  test("daily update timer logs failures instead of throwing", async () => {
    const c = setup();
    c.fetch.on("GET", /releases\/latest/, () => jsonRes({}, 500));
    c.orch.start(60_000, 5);
    await until(() => c.logs.recent().some((l) => l.line.includes("runner update failed: failed to fetch runner release: HTTP 500")));
    c.orch.stop();
  });  test("ensureRunnerDist errors", async () => {
    const c = setup({ seed: false });
    c.fetch
      .on("GET", /releases\/latest/, () => jsonRes({ tag_name: "v2", assets: [{ name: "actions-runner-linux-x64-2.tar.gz", browser_download_url: "https://dl/x" }] }))
      .on("GET", /dl\/x/, () => new Response("", { status: 404 }));
    await expect(c.orch.ensureRunnerDist()).rejects.toThrow("HTTP 404");
    c.fetch.on("GET", /dl\/x/, () => new Response("bad"));
    c.exec.on((x) => (x[0] === "tar" ? { code: 2, stderr: "not gzip" } : undefined));
    await expect(c.orch.ensureRunnerDist()).rejects.toThrow("not gzip");
  });

  test("wipe falls back to a root container for undeletable files", async () => {
    const c = setup();
    const dir = join(c.cfg.hostTmpDir, "ghaar-locked");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "f"), "x");
    chmodSync(join(dir, "sub"), 0o500);
    c.exec.on((x) => {
      if (x.includes("/host/ghaar-locked:/wipe")) {
        chmodSync(join(dir, "sub"), 0o700);
        return { code: 0 };
      }
      return undefined;
    });
    await c.orch.wipe(dir, "/host/ghaar-locked");
    expect(existsSync(dir)).toBe(false);
    expect(c.exec.find((x) => x.includes("alpine:3"))[0]).toEqual(["docker", "run", "--rm", "-v", "/host/ghaar-locked:/wipe", "alpine:3", "sh", "-c", "rm -rf /wipe/* /wipe/.[!.]* /wipe/..?*"]);

    // still undeletable after fallback -> recorded, not thrown
    const dir2 = join(c.cfg.hostTmpDir, "ghaar-stuck");
    mkdirSync(join(dir2, "sub"), { recursive: true });
    writeFileSync(join(dir2, "sub", "f"), "x");
    chmodSync(join(dir2, "sub"), 0o500);
    await c.orch.wipe(dir2, "/host/ghaar-stuck");
    expect(c.orch.lastError).toContain("could not remove");
    chmodSync(join(dir2, "sub"), 0o700);
  });

  test("pre-warm images: built from a temp context, promoted after the credential check; labels on commits (#79)", async () => {
    const c = setup();
    const out: string[] = [];
    const code = await c.orch.buildCacheImage({ dockerfile: "FROM x", files: { "warm.sh": "echo" }, tag: "ghaar-cache/universal:candidate-prewarm", log: (l) => out.push(l) });
    expect(code).toBe(0);
    const build = c.exec.find((x) => x[1] === "build")[0]!;
    expect(build.slice(0, 5)).toEqual(["docker", "build", "--progress=plain", "-t", "ghaar-cache/universal:candidate-prewarm"]);
    expect(existsSync(build[5]!)).toBe(false); // context dir removed afterwards
    c.exec.log(build[5]!, "#1 done");
    expect(out).toEqual(["#1 done"]);
    expect(await c.orch.promoteCacheImage("ghaar-cache/universal:candidate-prewarm", "ghaar-cache/universal:latest", "img:base")).toBe(true);
    expect(c.exec.find((x) => x[1] === "tag")[0]).toEqual(["docker", "tag", "ghaar-cache/universal:candidate-prewarm", "ghaar-cache/universal:latest"]);
    expect(c.exec.find((x) => x[1] === "rmi").at(-1)).toEqual(["docker", "rmi", "-f", "ghaar-cache/universal:candidate-prewarm"]);
    // labels (the pre-warm step hash) go onto job cache commits too
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "inspect" ? { code: 1 } : undefined));
    await (c.orch as any).local.commitCache("ghaar-x", "ghaar-cache/universal:latest", 7, { "ghaar.prewarm": "abc" });
    expect(c.exec.find((x) => x[1] === "commit").at(-1)).toEqual(["docker", "commit", "--change", "LABEL ghaar.prewarm=abc", "ghaar-x", "ghaar-cache/universal:candidate-ghaar-x"]);
    // replace = true skips the freshness check
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "inspect" && x[4]?.startsWith("{{.Created") ? { stdout: new Date(c.clock.now).toISOString() } : undefined));
    expect(await (c.orch as any).local.commitCache("ghaar-x", "ghaar-cache/universal:latest", 7, {}, true)).toBe(true);
    // label lookup: present, "<no value>", missing image
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "inspect" && x[4]?.includes("ghaar.prewarm") ? { stdout: "abc\n" } : undefined));
    expect(await c.orch.cacheLabel("ghaar-cache/universal:latest")).toBe("abc");
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "inspect" && x[4]?.includes("ghaar.prewarm") ? { stdout: "<no value>" } : undefined));
    expect(await c.orch.cacheLabel("ghaar-cache/universal:latest")).toBeNull();
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "inspect" && x[4]?.includes("ghaar.prewarm") ? { code: 1 } : undefined));
    expect(await c.orch.cacheLabel("ghaar-cache/universal:latest")).toBeNull();
  });


  test("a docker that can't export runner layers turns job commits off once, without an error banner (#79)", async () => {
    const c = setup();
    c.store.updateProfile(1, { ...c.store.universalProfile(), minStandby: 0, autoCommitCache: true });
    await c.orch.init();
    c.exec.on((x) => (x[1] === "image" && x[2] === "inspect" ? { code: 1 } : x[1] === "commit" ? { code: 1, stderr: "failed to export layer: CreateDiff: mount callback failed: lstat …/hooks: no such file or directory" } : undefined));
    const finish = async (id: number) => {
      await c.orch.dispatch(c.target, id);
      const r = [...c.orch.runners.values()].find((x) => x.jobId === id)!;
      c.exec.log(r.name, "Running job: build");
      r.result = "Succeeded";
      c.exec.exit(r.name, 0);
      await r.exited;
    };
    await finish(1);
    expect(c.orch.commitUnsupported).toBe(true);
    expect(c.orch.lastError).toBeNull();
    await finish(2);
    expect(c.exec.find((x) => x[1] === "commit")).toHaveLength(1); // not tried again
  });

  test("cache image use and expiry are tracked (#87)", async () => {
    const c = setup();
    c.exec.on((x) => (x[1] === "image" && x[2] === "inspect" && x[4] === "{{.Created}}" ? { stdout: new Date(c.clock.now - 86_400_000).toISOString() } : undefined));
    await c.orch.init(); // the standby starts from the (valid) cache image
    expect(c.orch.cacheUsedAt.get("ghaar-cache/universal:latest")).toBe(c.clock.now);
    expect(await c.orch.cacheLeft("ghaar-cache/universal:latest")).toBe((c.store.getSettings().cacheTtlDays - 1) * 86_400_000);
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "inspect" ? { code: 1 } : undefined));
    expect(await c.orch.cacheLeft("ghaar-cache/none:latest")).toBeNull();
  });

  test("default clock", () => {
    const c = setup();
    const o = new Orchestrator({ ...(c.orch as any).d, now: undefined });
    expect(o.counts().total).toBe(0);
  });
});

describe("scheduled pre-pull (#35)", () => {
  const pulls = (c: Ctx) => c.exec.find((x) => x[1] === "pull").map((x) => x[3]);

  test("scheduled prepull pulls each profile image once per node", async () => {
    const c = setup();
    c.store.createProfile({ name: "a", image: "img/a:1", entrypoint: "", extraFlags: "", labels: [], autoCommitCache: false, minStandby: 0, maxJobMinutes: 60 });
    c.store.createProfile({ name: "b", image: "img/a:1", entrypoint: "", extraFlags: "", labels: [], autoCommitCache: false, minStandby: 0, maxJobMinutes: 60 });
    c.store.createProfile({ name: "c", image: "", entrypoint: "", extraFlags: "", labels: [], autoCommitCache: false, minStandby: 0, maxJobMinutes: 60 });
    // off by default
    await c.orch.maybePrepull();
    expect(pulls(c)).toEqual([]);
    const day = Date.UTC(2026, 11, 20);
    c.store.updateSettings({ prepullAt: "04:00" });
    // booted after today's time: wait for tomorrow (a restart must not pull again)
    c.clock.now = day + 10 * 3_600_000;
    await c.orch.maybePrepull();
    expect(pulls(c)).toEqual([]);
    // tomorrow, before the time: nothing; after: once
    c.clock.now = day + 86_400_000 + 3 * 3_600_000;
    await c.orch.maybePrepull();
    expect(pulls(c)).toEqual([]);
    c.clock.now = day + 86_400_000 + 4 * 3_600_000;
    await c.orch.maybePrepull();
    await c.orch.maybePrepull();
    expect(pulls(c)).toEqual([c.cfg.defaultImage, "img/a:1"]); // shared images pulled once
    expect(c.logs.recent().at(-1)!.line).toContain("pre-pulled img/a:1");
  });

  test("booting before the time pulls the same day; failures are reported; concurrent calls share one run", async () => {
    const c = setup();
    c.store.updateSettings({ prepullAt: "04:00" });
    c.clock.now = Date.UTC(2026, 11, 20, 1);
    await c.orch.maybePrepull();
    c.exec.on((cmd) => (cmd[1] === "pull" ? { code: 1, stderr: "manifest unknown" } : undefined));
    c.clock.now = Date.UTC(2026, 11, 20, 5);
    const [a, b] = [c.orch.prepull(), c.orch.prepull()];
    expect(await a).toEqual([]);
    expect(await b).toEqual([]);
    expect(pulls(c)).toHaveLength(1);
    expect(c.orch.lastError).toContain("pre-pull of");
    expect(c.orch.lastError).toContain("manifest unknown");
    await c.orch.maybePrepull();
    expect(pulls(c)).toHaveLength(2);
  });
});

describe("remote hosts (#15, #17)", () => {
  /** A RunnerHost double that records calls and lets the test end runners. */
  function fakeHost(id: string, arch = "x64") {
    const calls: string[] = [];
    const waits = new Map<string, (code: number) => void>();
    const lines = new Map<string, (l: string) => void>();
    const host = {
      id,
      arch,
      start: async (s: { name: string; jit?: string }) => (calls.push(`start ${s.name}${s.jit ? " jit" : ""}`), { fromCache: false }),
      writeJit: async (n: string) => void calls.push(`jit ${n}`),
      logs: (n: string, f: (l: string) => void) => (lines.set(n, f), { kill: () => {} }),
      wait: (n: string) => new Promise<number>((r) => waits.set(n, r)),
      oomKilled: async () => false,
      reapSiblings: async (n: string) => void calls.push(`reap ${n}`),
      commitCache: async () => false,
      rm: async (ns: string[]) => void calls.push(`rm ${ns.join(",")}`),
      cleanup: async (n: string) => void calls.push(`cleanup ${n}`),
      pull: async (i: string) => void calls.push(`pull ${i}`),
      hygiene: async () => void calls.push("hygiene"),
    };
    return { host, calls, waits, lines };
  }

  test("GPU profile jobs land only on GPU nodes; load spreads across equal nodes; unplaceable jobs say why (#16)", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0 });
    c.store.updateSettings({ globalMaxRunners: 4 });
    const a = fakeHost("a");
    const b = fakeHost("b");
    const gpu = fakeHost("gpu-box");
    c.orch.setRemote({ host: a.host, max: 2, labels: ["x64"], online: true });
    c.orch.setRemote({ host: b.host, max: 2, labels: ["x64"], online: true });
    await c.orch.reconcile();
    // equal remote nodes (local avoided) share the load evenly
    const t = c.store.updateTarget(c.target.id, { ...c.target, maxConcurrency: 8, avoidNodes: ["local"] })!;
    for (let i = 1; i <= 4; i++) expect(await c.orch.dispatch(t, i)).toBe(true);
    expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
    // all full: refused with a reason surfaced in status()
    expect(await c.orch.dispatch(t, 5)).toBe(false);
    expect(c.orch.status().waiting).toEqual([{ jobId: 5, target: "o/r", reason: "all 2 matching nodes are full", at: c.clock.now }]);
    expect(c.orch.status().nodes.map((n) => [n.id, n.used, n.max])).toEqual([["local", 0, 4], ["a", 2, 2], ["b", 2, 2]]);
    // a GPU profile has no GPU node yet → says so; once one joins its jobs go only there and the reason clears
    const gp = c.store.createProfile({ ...p, name: "cuda", labels: ["cuda"], nodeLabels: ["gpu"] });
    expect(await c.orch.dispatch(t, 6, gp.id)).toBe(false);
    expect(c.orch.waiting.get(6)!.reason).toBe("no node has gpu (avoiding local)");
    c.orch.setRemote({ host: gpu.host, max: 2, labels: ["x64", "gpu"], online: true });
    expect(await c.orch.dispatch(t, 6, gp.id)).toBe(true);
    expect(await c.orch.dispatch(t, 7, gp.id)).toBe(true);
    expect(gpu.calls.filter((x) => x.startsWith("start"))).toHaveLength(2);
    expect(c.orch.waiting.has(6)).toBe(false);
    // stale reasons drop out of status after 5 minutes
    c.clock.now += 6 * 60_000;
    expect(c.orch.status().waiting).toEqual([]);
  });

  test("a standby on a node the job may not use is not handed the job (#16)", async () => {
    const c = setup();
    await c.orch.init(); // one local standby
    const t = c.store.updateTarget(c.target.id, { ...c.target, avoidNodes: ["local"] })!;
    expect(await c.orch.dispatch(t, 1)).toBe(false);
    expect(c.orch.waiting.get(1)!.reason).toBe("no node offers the job's labels (avoiding local)");
    expect([...c.orch.runners.values()].map((r) => r.kind)).toEqual(["standby"]);
    expect(await c.orch.dispatch(c.target)).toBe(true); // manual dispatch (no job id): nothing recorded
  });

  test("reconcile keeps standby per node and rebalances on node join/leave (#17)", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0 });
    const cuda = c.store.createProfile({ ...p, name: "cuda", labels: ["cuda"], minStandby: 0, nodeLabels: ["gpu"] });
    const n = fakeHost("box");
    const starts = () => n.calls.filter((x) => x.startsWith("start")).length;
    const onBox = (pid: number) => [...c.orch.runners.values()].filter((r) => r.node === "box" && r.kind === "standby" && r.profileId === pid && !r.cancelled);
    // join with opt-in standby: 2 universal; cuda is skipped (box lacks the gpu node label)
    c.orch.setRemote({ host: n.host, max: 3, labels: ["x64"], online: true, standby: { universal: 2, cuda: 1 } });
    await c.orch.reconcile();
    expect(onBox(p.id)).toHaveLength(2);
    expect(onBox(cuda.id)).toHaveLength(0);
    expect(c.orch.standbyWanted(cuda, c.orch.hostById("box")!)).toBe(0);
    // setting lowered → idle extras are trimmed on the node
    c.orch.setRemote({ host: n.host, max: 3, labels: ["x64", "gpu"], online: true, standby: { universal: 1, cuda: 1 } });
    await c.orch.reconcile();
    expect(onBox(p.id)).toHaveLength(1);
    expect(n.calls.some((x) => x.startsWith("rm "))).toBe(true);
    expect(onBox(cuda.id)).toHaveLength(1); // gpu label now present
    // node leaves: nothing is spawned for it; it rejoins: its pool is rebuilt
    c.orch.nodeLost("box");
    const before = starts();
    await c.orch.reconcile();
    expect(starts()).toBe(before);
    expect(c.orch.standbyWanted(p, { ...c.orch.hostById("box")!, online: false })).toBe(0);
    c.orch.setRemote({ host: n.host, max: 3, labels: ["x64", "gpu"], online: true, standby: { universal: 1 } });
    await c.orch.reconcile();
    expect(onBox(p.id)).toHaveLength(1);
    // the node's slots cap its standby; spawn failures are reported with the node name
    n.host.start = async () => {
      throw new Error("disk full");
    };
    c.orch.setRemote({ host: n.host, max: 9, labels: ["x64"], online: true, standby: { universal: 3 } });
    await c.orch.reconcile();
    expect(c.orch.lastError).toBe("standby spawn failed for universal on box: disk full");
  });

  test("cold starts (no standby) record their latency per node; warm ones don't (#17)", async () => {
    const c = setup();
    c.store.updateProfile(c.store.universalProfile().id, { ...c.store.universalProfile(), minStandby: 0 });
    await c.orch.init();
    expect(c.orch.coldStartSec("local")).toBeNull();
    for (const [i, ms] of [[1, 4000], [2, 12000], [3, 8000]] as const) {
      await c.orch.dispatch(c.target, i);
      const r = [...c.orch.runners.values()].find((x) => x.jobId === i)!;
      expect(r.cold).toBe(true);
      c.clock.now += ms;
      c.exec.log(r.name, "2024-01-01 Running job: build");
      c.exec.log(r.name, "2024-01-01 Running job: build"); // counted once
      c.exec.exit(r.name, 0);
      await r.exited;
    }
    expect(c.orch.coldStartSec("local")).toBe(8); // median
    // a warm standby taking a job is not a cold start
    await c.orch.manualSpawn(c.store.universalProfile().id);
    const s = [...c.orch.runners.values()][0]!;
    expect(s.cold).toBe(false);
    await c.orch.dispatch(c.target, 9);
    c.clock.now += 60_000;
    c.exec.log(s.name, "2024-01-01 Running job: build");
    expect(c.orch.coldStartSec("local")).toBe(8);
  });

  test("remote node defaults to zero standby and spawns only on dispatch", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 1 });
    const n = fakeHost("box");
    c.orch.setRemote({ host: n.host, max: 3, labels: ["x64"], online: true });
    await c.orch.reconcile();
    // standby lives on the controller only
    expect([...c.orch.runners.values()].map((r) => [r.kind, r.node])).toEqual([["standby", "local"]]);
    expect(n.calls).toEqual([]);
    expect(c.orch.counts().max).toBe(7);
    // fill the local host: the next cold runner goes to the node, JIT included
    c.store.updateSettings({ globalMaxRunners: 1 });
    expect(await c.orch.dispatch(c.target, 1)).toBe(true); // takes the local standby
    expect(await c.orch.dispatch(c.target, 2)).toBe(true);
    expect(n.calls).toEqual([expect.stringMatching(/^start ghaar-\w+ jit$/)]);
    const remote = [...c.orch.runners.values()].find((r) => r.node === "box")!;
    // its standby can be handed a job too (writeJit goes to the node)
    remote.kind = "standby";
    remote.target = remote.targetId = remote.assignedAt = null;
    expect(await c.orch.dispatch(c.target, 3)).toBe(true);
    expect(n.calls.at(-1)).toBe(`jit ${remote.name}`);
    // timeouts, drain and pre-pull reach the node
    c.clock.now += 61 * 60_000;
    await c.orch.checkWatchdog();
    expect(n.calls).toContain(`rm ${remote.name}`);
    c.store.updateSettings({ prepullAt: "" });
    await c.orch.prepull();
    expect(n.calls.filter((x) => x.startsWith("pull"))).toHaveLength(1);
    n.host.pull = async () => {
      throw new Error("no space");
    };
    await c.orch.prepull();
    expect(c.orch.lastError).toBe(`pre-pull of ${c.cfg.defaultImage} on box failed: no space`);
    // normal exit cleans up on the node
    n.waits.get(remote.name)!(0);
    await until(() => !c.orch.runners.has(remote.name));
    expect(n.calls).toEqual(expect.arrayContaining([`reap ${remote.name}`, `cleanup ${remote.name}`]));
    expect(c.orch.status().runners.every((r) => r.node === "local")).toBe(true);
  });

  test("runners on a lost node are marked lost, alerted and removed from capacity", async () => {
    const c = setup();
    const p = c.store.universalProfile();
    c.store.updateProfile(p.id, { ...p, minStandby: 0 });
    c.store.updateSettings({ globalMaxRunners: 1 });
    const n = fakeHost("box", "arm64");
    c.orch.setRemote({ host: n.host, max: 2, labels: ["arm64", "gpu"], online: true });
    // an arm64/gpu job can only go to the node; plain jobs fill the controller first
    expect(await c.orch.dispatch(c.target, 1, undefined, undefined, ["self-hosted-autoscale", "arm64", "gpu"])).toBe(true);
    const r = [...c.orch.runners.values()][0]!;
    expect(r.node).toBe("box");
    n.lines.get(r.name)!("Running job: build");
    expect(c.orch.counts().max).toBe(3);
    c.orch.nodeLost("box");
    c.orch.nodeLost("unknown"); // no-op
    expect(r.lost).toBe(true);
    expect(c.orch.counts().max).toBe(1);
    expect(c.orch.hostLabelSets()).toEqual([["x64"]]);
    expect(c.alerts.map((a) => a.title)).toContain("Node offline: box");
    // nothing more lands there, nor on its leftovers
    expect(await c.orch.dispatch(c.target, 2, undefined, undefined, ["self-hosted-autoscale", "gpu"])).toBe(false);
    await c.orch.drain();
    c.orch.resume();
    // the runner's wait ends (the registry does this): recorded as an infra failure, no calls to the dead node
    const before = n.calls.length;
    n.waits.get(r.name)!(-1);
    await until(() => c.store.listJobs().length === 1);
    expect(c.store.listJobs()[0]).toMatchObject({ status: "infra", runner: r.name });
    expect(n.calls.length).toBe(before);
    expect(c.alerts.at(-1)!.message).toContain("node box lost");
    // removing the node forgets it; a node with no runners goes quietly
    const quiet = fakeHost("quiet");
    c.orch.setRemote({ host: quiet.host, max: 1, labels: ["x64"], online: true });
    c.orch.removeRemote("quiet");
    c.orch.removeRemote("box");
    expect(c.orch.hostById("box")).toBeUndefined();
    expect(c.alerts.filter((a) => a.title === "Node offline: quiet")).toEqual([]);
  });
});
