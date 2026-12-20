import { describe, expect, test } from "bun:test";
import { detectHostPaths, pathsFromMounts, runDoctor, type Check, type DoctorDeps } from "../src/doctor.ts";
import { FakeExec, FakeFetch, tempDir, testConfig } from "./helpers.ts";

const GB = 1024 ** 3;

describe("host path detection (#3)", () => {
  test("data = source mounted at DATA_DIR; tmp = identical-path mount (not the docker socket)", () => {
    const mounts = [
      { Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" },
      { Source: "/srv/compose/data", Destination: "/data" },
      { Source: "/tmp/ghaar", Destination: "/tmp/ghaar" },
    ];
    expect(pathsFromMounts(mounts, "/data")).toEqual({ hostDataDir: "/srv/compose/data", hostTmpDir: "/tmp/ghaar" });
    expect(pathsFromMounts([mounts[0]!], "/data")).toEqual({});
  });

  test("detectHostPaths inspects our own container; null outside a container or on bad output", async () => {
    const exec = new FakeExec();
    exec.on((x) => (x[1] === "inspect" && x.at(-1) === "abc" ? { stdout: JSON.stringify([{ Source: "/h/d", Destination: "/data" }]) } : x[1] === "inspect" && x.at(-1) === "bad" ? { stdout: "not json" } : x[1] === "inspect" ? { code: 1 } : undefined));
    expect(await detectHostPaths(exec, "docker", "abc", "/data")).toEqual({ hostDataDir: "/h/d" });
    expect(exec.calls.at(-1)).toEqual(["docker", "inspect", "--format", "{{json .Mounts}}", "abc"]);
    expect(await detectHostPaths(exec, "docker", "nope", "/data")).toBeNull();
    expect(await detectHostPaths(exec, "docker", "bad", "/data")).toBeNull();
  });
});

describe("doctor (#3)", () => {
  function deps(over: Partial<DoctorDeps> = {}, docker: Record<string, unknown> = {}) {
    const cfg = testConfig();
    const exec = new FakeExec();
    exec.on((x) => {
      if (x[1] === "version") return "version" in docker ? (docker.version as any) : { stdout: "27.3.1\n" };
      if (x[1] === "info") return "info" in docker ? (docker.info as any) : { stdout: JSON.stringify({ SecurityOptions: ["name=seccomp"], CgroupVersion: "2" }) };
      return undefined;
    });
    const NOW = Date.parse("2026-01-01T00:00:00Z");
    const fetch = new FakeFetch().on("GET", /zen/, () => new Response("ok", { headers: { date: new Date(NOW + 2000).toUTCString() } }));
    const d: DoctorDeps = { cfg, exec, fetch: fetch.fn, detected: { hostDataDir: cfg.hostDataDir, hostTmpDir: cfg.hostTmpDir }, arch: "x64", now: () => NOW, freeBytes: () => 50 * GB, ...over };
    return { d, cfg, NOW };
  }
  const byName = (cs: Check[]) => Object.fromEntries(cs.map((c) => [c.name, c])) as Record<string, Check>;

  test("healthy install: everything ok", async () => {
    const r = byName(await runDoctor(deps().d));
    for (const n of ["docker daemon", "docker mode", "cgroups", "disk space", "architecture", "github reachable", "clock", "host paths", "tmp mount"]) expect(r[n]).toMatchObject({ status: "ok" });
    expect(r["docker daemon"]!.detail).toBe("Docker 27.3.1");
  });

  test("each problem is reported with a fix", async () => {
    const { d } = deps({ detected: { hostDataDir: "/elsewhere" }, arch: "arm64", freeBytes: () => 5 * GB }, { info: { stdout: JSON.stringify({ SecurityOptions: ["name=rootless"], CgroupVersion: "1" }) } });
    const r = byName(await runDoctor(d));
    expect(r["docker mode"]).toMatchObject({ status: "warn", detail: "rootless / user-namespaced daemon" });
    expect(r.cgroups).toMatchObject({ status: "warn" });
    expect(r["disk space"]).toMatchObject({ status: "warn" });
    expect(r.architecture).toMatchObject({ status: "warn", detail: "arm64" });
    expect(r["host paths"]).toMatchObject({ status: "fail" });
    expect(r["host paths"]!.detail).toContain("but the mount is /elsewhere");
    for (const c of Object.values(r)) if (c.status !== "ok") expect((c as any).fix).toBeTruthy();
  });

  test("daemon down, tiny disk, unreachable GitHub, no container, tmp not mounted", async () => {
    const { d } = deps({ detected: null, freeBytes: () => GB, fetch: async () => { throw new Error("ENOTFOUND"); } }, { version: { code: 1, stderr: "Cannot connect" } });
    d.cfg.hostTmpDir = "/definitely/not/here";
    const r = byName(await runDoctor(d));
    expect(r["docker daemon"]).toMatchObject({ status: "fail", detail: "Cannot connect" });
    expect(r["docker mode"]).toBeUndefined();
    expect(r["disk space"]).toMatchObject({ status: "fail" });
    expect(r["github reachable"]).toMatchObject({ status: "fail", detail: "ENOTFOUND" });
    expect(r["host paths"]).toMatchObject({ status: "warn" });
    expect(r["tmp mount"]).toMatchObject({ status: "fail", fix: "mount /definitely/not/here:/definitely/not/here" });
    const { d: d2 } = deps({}, { version: { code: 1, stderr: "" }, info: { code: 1 } });
    expect(byName(await runDoctor(d2))["docker daemon"]!.detail).toBe("unreachable");
  });

  test("clock skew tiers; missing Date header; failing docker info", async () => {
    const at = (offset: number | null) =>
      deps({ fetch: async () => new Response("", { headers: offset === null ? {} : { date: new Date(Date.parse("2026-01-01T00:00:00Z") + offset).toUTCString() } }) }, { info: { code: 1 } }).d;
    expect(byName(await runDoctor(at(60_000))).clock).toMatchObject({ status: "warn" });
    expect(byName(await runDoctor(at(10 * 60_000))).clock).toMatchObject({ status: "fail" });
    expect(byName(await runDoctor(at(null))).clock).toMatchObject({ status: "warn", detail: "GitHub sent no Date header" });
    expect(byName(await runDoctor(at(0)))).toMatchObject({ "docker mode": { status: "ok" }, cgroups: { detail: "cgroup v?" } });
  });

  test("real disk probe works", async () => {
    const { d } = deps({ freeBytes: undefined });
    d.cfg.dataDir = tempDir();
    expect(byName(await runDoctor(d))["disk space"]!.status).toMatch(/ok|warn|fail/);
  });
});
