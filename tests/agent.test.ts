import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Agent, agentUrl, type ConnectHandlers } from "../src/agent.ts";
import type { AgentMessage } from "../src/agent-protocol.ts";
import { Docker } from "../src/docker.ts";
import { LocalHost } from "../src/host.ts";
import { FakeExec, FakeFetch, seedRunnerDist, testConfig, until } from "./helpers.ts";

const HOOKS = new URL("../hooks", import.meta.url).pathname;
const SPEC = { name: "ghaar-abc123", kind: "active" as const, profileId: 1, image: "img", useCache: false, cacheRef: "ghaar-cache/x:latest", cacheTtlDays: 7, entrypoint: "", extraFlags: "", jit: "THE-JIT" };

/** An agent on a FakeExec-backed LocalHost with a scripted connection. */
function setup(allowed: string[] = []) {
  const cfg = testConfig({ HOOKS_DIR: HOOKS });
  seedRunnerDist(cfg);
  const exec = new FakeExec();
  const host = new LocalHost({ cfg, docker: new Docker(exec), exec, fetch: new FakeFetch().fn, log: () => {}, error: () => {}, arch: "x64" });
  const conns: { url: string; token: string; h: ConnectHandlers; sent: AgentMessage[]; closed: boolean }[] = [];
  const timers: (() => void)[] = [];
  const intervals: (() => void)[] = [];
  const lines: string[] = [];
  const saved: string[] = [];
  const agent = new Agent({
    host,
    url: "https://ci.example.com/",
    token: "ghaarjoin_t",
    version: "1.0.0",
    allowedFlags: new Set(allowed),
    log: (l) => lines.push(l),
    saveSecret: (s) => saved.push(s),
    connect: (url, token, h) => {
      const c = { url, token, h, sent: [] as AgentMessage[], closed: false };
      conns.push(c);
      return { send: (d) => c.sent.push(JSON.parse(d)), close: () => (c.closed = true) };
    },
    setTimeout: ((fn: () => void) => timers.push(fn)) as unknown as typeof setTimeout,
    setInterval: ((fn: () => void) => (intervals.push(fn), 1)) as unknown as typeof setInterval,
  });
  const conn = () => conns.at(-1)!;
  const req = async (id: number, op: Record<string, unknown>) => {
    await agent.onMessage(JSON.stringify({ type: "req", id, ...op }));
    return conn().sent.find((m) => m.type === "res" && m.id === id);
  };
  return { cfg, exec, host, agent, conns, conn, timers, intervals, lines, saved, req };
}

describe("ghaar agent (#15)", () => {
  test("agent executes start/stop/reap via FakeExec and streams logs", async () => {
    const c = setup();
    c.agent.start();
    expect(c.conn().url).toBe("wss://ci.example.com/api/agent/ws");
    expect(c.conn().token).toBe("ghaarjoin_t");
    c.conn().h.open();
    await c.agent.onMessage(JSON.stringify({ type: "welcome", node: "n1", protocol: 1, secret: "ghaarnode_s" }));
    expect(c.saved).toEqual(["ghaarnode_s"]);
    expect(c.conn().sent[0]).toMatchObject({ type: "hello", protocol: 1, version: "1.0.0", runners: [] });
    expect((c.conn().sent[0] as { inventory: { arch: string } }).inventory.arch).toBe("x64");

    expect(await c.req(1, { op: "start", spec: SPEC })).toEqual({ type: "res", id: 1, ok: true, result: { fromCache: false } });
    expect(readFileSync(join(c.cfg.hostTmpDir, SPEC.name, "tmp", ".jit"), "utf8")).toBe("THE-JIT");
    expect(c.exec.find((x) => x[1] === "run" && x[2] === "-d")).toHaveLength(1);
    expect(await c.req(2, { op: "watch", name: SPEC.name })).toEqual({ type: "res", id: 2, ok: true });
    await c.req(3, { op: "watch", name: SPEC.name }); // idempotent
    expect(c.exec.find((x) => x[1] === "logs")).toHaveLength(1);
    c.exec.log(SPEC.name, "Running job: build");
    expect(c.conn().sent.at(-1)).toEqual({ type: "log", name: SPEC.name, line: "Running job: build" });
    expect(c.agent.runners.has(SPEC.name)).toBe(true);
    // heartbeat carries the inventory
    c.intervals[0]!();
    expect(c.conn().sent.at(-1)).toMatchObject({ type: "heartbeat", inventory: { cpus: expect.any(Number) } });
    // the rest of the operations
    await c.req(4, { op: "writeJit", name: SPEC.name, jit: "J2" });
    expect(readFileSync(join(c.cfg.hostTmpDir, SPEC.name, "tmp", ".jit"), "utf8")).toBe("J2");
    expect(await c.req(5, { op: "oomKilled", name: SPEC.name })).toEqual({ type: "res", id: 5, ok: true, result: false });
    await c.req(6, { op: "reapSiblings", name: SPEC.name });
    expect(await c.req(7, { op: "commitCache", name: SPEC.name, ref: "r:1", ttlDays: 7 })).toMatchObject({ ok: true, result: true });
    await c.req(8, { op: "pull", image: "img" });
    await c.req(9, { op: "hygiene" });
    expect(await c.req(10, { op: "frobnicate" })).toEqual({ type: "res", id: 10, ok: false, error: "unknown op frobnicate" });
    // stop: rm, exit code streams back, cleanup
    await c.req(11, { op: "rm", names: [SPEC.name] });
    await until(() => c.conn().sent.some((m) => m.type === "exit"));
    expect(c.conn().sent.find((m) => m.type === "exit")).toEqual({ type: "exit", name: SPEC.name, code: 137 });
    expect(c.agent.runners.size).toBe(0);
    expect(c.exec.killed).toContain(SPEC.name);
    await c.req(12, { op: "cleanup", name: SPEC.name });
    expect(existsSync(join(c.cfg.hostTmpDir, SPEC.name))).toBe(false);
    const ops = c.exec.calls.map((x) => x.slice(1, 3).join(" "));
    expect(ops).toContain("inspect --format");
    expect(ops).toContain("commit ghaar-abc123");
    expect(ops).toContain("pull -q");
  });

  test("events while disconnected are queued; reconnects back off; the secret is used after joining", async () => {
    const c = setup();
    c.agent.start();
    await c.agent.onMessage(JSON.stringify({ type: "welcome", node: "n1", protocol: 1, secret: "ghaarnode_s" }));
    await c.req(1, { op: "start", spec: { ...SPEC, jit: undefined } });
    await c.req(2, { op: "watch", name: SPEC.name });
    c.conn().h.close(1006, "");
    expect(c.lines.at(-1)).toBe("[ghaar-agent] disconnected (1006); retrying in 1s");
    c.exec.log(SPEC.name, "while away");
    c.intervals[0]!(); // no heartbeat while disconnected
    c.exec.exit(SPEC.name, 0);
    await Bun.sleep(1);
    c.timers.shift()!();
    expect(c.conns).toHaveLength(2);
    expect(c.conn().token).toBe("ghaarnode_s");
    // a second drop before the welcome doubles the wait
    c.conn().h.close(1006, "gone");
    expect(c.lines.at(-1)).toBe("[ghaar-agent] disconnected (1006 gone); retrying in 2s");
    c.timers.shift()!();
    c.conn().h.open(); // resets the backoff
    await c.agent.onMessage(JSON.stringify({ type: "welcome", node: "n1", protocol: 1 }));
    expect(c.saved).toEqual(["ghaarnode_s"]);
    expect(c.conn().sent.map((m) => m.type)).toEqual(["hello", "log", "exit"]);
    expect(c.conn().sent[0]).toMatchObject({ runners: [] });
    // stopping: no reconnect
    c.agent.stop();
    c.conn().h.close(1000, "");
    expect(c.timers).toHaveLength(0);
    // a stopped agent's pending retry does nothing
    c.agent.start();
    c.conn().h.close(1006, "");
    c.agent.stop();
    const before = c.conns.length;
    c.timers.shift()!();
    expect(c.conns).toHaveLength(before);
  });

  test("a controller refusal stops reconnecting", () => {
    const c = setup();
    c.agent.start();
    c.conn().h.close(4403, "node removed or disabled");
    expect(c.lines.at(-1)).toBe("[ghaar-agent] controller refused this node (4403 node removed or disabled); not reconnecting");
    expect(c.timers).toHaveLength(0);
  });

  test("agentUrl", () => {
    expect(agentUrl("http://h:8080")).toBe("ws://h:8080/api/agent/ws");
    expect(agentUrl("https://h/")).toBe("wss://h/api/agent/ws");
  });
});

describe("GPU inventory (#72)", () => {
  test("inventory includes GPUs from nvidia-smi / rocm-smi via FakeExec; no GPU tools → empty list", async () => {
    const { detectGpus, gpuLabels, sysfsGpus } = await import("../src/gpu.ts");
    const { FakeExec, tempDir } = await import("./helpers.ts");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const nv = new FakeExec().on((x) => (x[0] === "nvidia-smi" ? { stdout: "NVIDIA RTX 4090, 24564\nNVIDIA T4, x\n" } : undefined));
    expect(await detectGpus(nv, "/nope")).toEqual([{ vendor: "nvidia", name: "NVIDIA RTX 4090", memBytes: 24564 * 1024 ** 2 }, { vendor: "nvidia", name: "NVIDIA T4" }]);
    const rocm = new FakeExec().on((x) => (x[0] === "nvidia-smi" ? { code: 127 } : x[0] === "rocm-smi" ? { stdout: "device,Card series,Card model,Card vendor\ncard0,Navi 32,AMD Radeon RX 7800 XT,AMD\n" } : undefined));
    expect(await detectGpus(rocm, "/nope")).toEqual([{ vendor: "amd", name: "AMD Radeon RX 7800 XT" }]);
    // neither tool: sysfs DRM devices (what a plain container sees)
    const drm = tempDir();
    const card = (n: string, files: Record<string, string>) => {
      mkdirSync(`${drm}/${n}/device`, { recursive: true });
      for (const [f, v] of Object.entries(files)) writeFileSync(`${drm}/${n}/device/${f}`, `${v}\n`);
    };
    card("card1", { vendor: "0x1002", device: "0x747e", mem_info_vram_total: "17163091968" });
    card("card0", { vendor: "0x8086", device: "0x46a6", product_name: "Intel Iris Xe" });
    card("card2", { vendor: "0x1af4" }); // virtio
    card("card3", {}); // no vendor file
    mkdirSync(`${drm}/card1-DP-1`);
    const none = new FakeExec().on((x) => (x[0] === "nvidia-smi" || x[0] === "rocm-smi" ? { code: 127 } : undefined));
    const gpus = await detectGpus(none, drm);
    expect(gpus).toEqual([
      { vendor: "intel", name: "Intel Iris Xe" },
      { vendor: "amd", name: "AMD GPU 0x747e", memBytes: 17163091968 },
      { vendor: "other", name: "OTHER GPU 0x1af4" },
    ]);
    expect(await detectGpus(none, "/does/not/exist")).toEqual([]);
    const throwing = new FakeExec().on(() => {
      throw new Error("ENOENT");
    });
    expect(await detectGpus(throwing, "/nope")).toEqual([]);
    expect(sysfsGpus("/nope")).toEqual([]);
    // labels: compute vendors only
    expect(gpuLabels(gpus)).toEqual(["gpu", "gpu-amd"]);
    expect(gpuLabels([{ vendor: "intel", name: "x" }])).toEqual([]);
    expect(gpuLabels(undefined)).toEqual([]);
  });
});
