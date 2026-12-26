import { describe, expect, test } from "bun:test";
import { detectHostPaths, parseMountinfo, pathsFromMounts, probeStorage, reportStorage, runDoctor, storageChecks, storageFindings, type Check, type DoctorDeps } from "../src/doctor.ts";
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

describe("storage health (#84)", () => {
  const MOUNTINFO = [
    "39 1 259:2 / / rw,noatime shared:1 - ext4 /dev/nvme0n1p2 rw",
    "61 39 0:43 / /mnt/bulk rw,noatime shared:30 - btrfs /dev/sdb2 rw,compress=zstd:9,space_cache=v2,subvolid=5,subvol=/",
    "70 39 0:50 / /fast rw shared:40 - btrfs /dev/nvme0n1p3 rw,compress=zstd:1",
    "71 39 0:51 / /odd rw shared:41 - xfs /dev/mapper/vg-data rw",
    "garbage line without separator",
  ].join("\n");
  const ROT = { sda: true, sdb: true, nvme0n1: false };

  test("maps paths to mount, device, disk type and compression (longest mount prefix)", () => {
    const m = parseMountinfo(MOUNTINFO);
    expect(m).toHaveLength(4);
    expect(m[1]).toMatchObject({ mountPoint: "/mnt/bulk", fstype: "btrfs", source: "/dev/sdb2" });
    const f = storageFindings(m, ROT, [
      { label: "docker data-root", path: "/mnt/bulk/docker" },
      { label: "data dir", path: "/fast/ghaar" },
      { label: "tmp dir", path: "/tmp/ghaar" },
      { label: "odd", path: "/odd" },
    ]);
    expect(f[0]).toEqual({ label: "docker data-root", path: "/mnt/bulk/docker", mountPoint: "/mnt/bulk", fstype: "btrfs", device: "sdb", rotational: true, compression: "zstd:9" });
    expect(f[1]).toMatchObject({ device: "nvme0n1", rotational: false, compression: "zstd:1" });
    expect(f[2]).toMatchObject({ mountPoint: "/", fstype: "ext4", device: "nvme0n1", compression: null });
    expect(f[3]).toMatchObject({ device: "mapper/vg-data", rotational: null }); // unknown device type
    expect(storageFindings([], ROT, [{ label: "x", path: "/x" }])[0]).toMatchObject({ mountPoint: "?", fstype: "?", device: "", rotational: null });
    expect(storageFindings(parseMountinfo("1 1 0:1 / /data/ rw - ext4 /dev/sda1 rw"), ROT, [{ label: "x", path: "/data/a" }])[0]!.device).toBe("sda");
  });

  test("spinning disks and heavy compression warn with the right fix; SSD + light compression is ok", () => {
    const f = storageFindings(parseMountinfo(MOUNTINFO), ROT, [
      { label: "hdd", path: "/mnt/bulk/docker" },
      { label: "ssd", path: "/fast" },
    ]);
    const [hdd, ssd] = storageChecks(f);
    expect(hdd).toMatchObject({ name: "storage: hdd", status: "warn" });
    expect(hdd!.detail).toContain("a spinning disk and heavy compression (zstd:9)");
    expect(hdd!.fix).toContain("SSD");
    expect(ssd).toEqual({ name: "storage: ssd", status: "ok", detail: "/fast → nvme0n1 (btrfs, compress=zstd:1)" });
    const zlib = storageChecks([{ label: "z", path: "/z", mountPoint: "/z", fstype: "btrfs", device: "nvme0n1", rotational: false, compression: "zlib" }])[0]!;
    expect(zlib.status).toBe("warn");
    expect(zlib.fix).toContain("compress=zstd:1");
    expect(storageChecks([{ label: "d", path: "/d", mountPoint: "/d", fstype: "btrfs", device: "x", rotational: null, compression: "zstd" }])[0]!.status).toBe("ok"); // default level 3
  });

  test("probe runs a helper container with the host PID namespace; failures skip the checks", async () => {
    const cfg = testConfig();
    const exec = new FakeExec();
    exec.on((x) => (x[1] === "run" && x.includes("--pid") ? { stdout: `${MOUNTINFO}\n-- rotational\nsdb 1\nnvme0n1 0\n` } : undefined));
    const f = await probeStorage(exec, "docker", "img", [{ label: "d", path: "/mnt/bulk/docker" }]);
    expect(f![0]).toMatchObject({ device: "sdb", rotational: true });
    expect(exec.calls[0]!.slice(0, 9)).toEqual(["docker", "run", "--rm", "--pid", "host", "--network", "none", "--entrypoint", "sh"]);
    const broken = new FakeExec().on((x) => (x[1] === "run" ? { code: 125, stderr: "no image" } : undefined));
    expect(await probeStorage(broken, "docker", "img", [])).toBeNull();
    // the doctor includes the storage checks (docker data-root from docker info)
    const d = new FakeExec().on((x) => (x[1] === "version" ? { stdout: "27\n" } : x[1] === "info" ? { stdout: JSON.stringify({ CgroupVersion: "2", DockerRootDir: "/mnt/bulk/docker" }) } : undefined));
    const seen: string[][] = [];
    const checks = await runDoctor({ cfg, exec: d, fetch: new FakeFetch().fn, detected: null, arch: "x64", freeBytes: () => 50 * GB, storage: async (paths) => (seen.push(paths.map((p) => p.label)), storageFindings(parseMountinfo(MOUNTINFO), ROT, paths)) });
    expect(seen[0]).toEqual(["docker data-root", "data dir", "tmp dir"]);
    expect(checks.find((c) => c.name === "storage: docker data-root")!.status).toBe("warn");
    // probe unavailable → no storage checks
    expect((await runDoctor({ cfg, exec: d, fetch: new FakeFetch().fn, detected: null, arch: "x64", freeBytes: () => 50 * GB, storage: async () => null })).some((c) => c.name.startsWith("storage:"))).toBe(false);
  });

  test("startup report keeps the checks and logs each warning once", async () => {
    const cfg = testConfig();
    const exec = new FakeExec().on((x) => (x[1] === "info" ? { stdout: "/mnt/bulk/docker\n" } : undefined));
    const sink = { checks: [] as Check[] };
    const logs: string[] = [];
    await reportStorage({ cfg, exec, storage: async (paths) => storageFindings(parseMountinfo(MOUNTINFO), ROT, paths) }, sink, (l) => logs.push(l));
    expect(sink.checks.map((c) => c.name)).toEqual(["storage: docker data-root", "storage: data dir", "storage: tmp dir"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toStartWith("[ghaar] storage: docker data-root: /mnt/bulk/docker → sdb");
    // docker info failing: still checks data/tmp
    const noInfo = new FakeExec().on((x) => (x[1] === "info" ? { code: 1 } : undefined));
    await reportStorage({ cfg, exec: noInfo, storage: async (paths) => storageFindings([], ROT, paths) }, sink, () => {});
    expect(sink.checks.map((c) => c.name)).toEqual(["storage: data dir", "storage: tmp dir"]);
  });
});
