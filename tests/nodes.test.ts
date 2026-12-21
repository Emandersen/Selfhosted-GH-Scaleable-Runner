import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Agent, wsConnect } from "../src/agent.ts";
import { Docker } from "../src/docker.ts";
import { GitHub } from "../src/github.ts";
import { LocalHost } from "../src/host.ts";
import { LogBus } from "../src/logs.ts";
import { NodeRegistry, type NodeSocket } from "../src/nodes.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { createHandler, websocketHandlers } from "../src/server.ts";
import { schedule, type NodeView, type PlacementRequest } from "../src/scheduler.ts";
import { DebugSessions, Terminals, type SpawnPty, type TermSocket } from "../src/debug.ts";
import { Watcher } from "../src/watcher.ts";
import { FakeExec, FakeFetch, jsonRes, patTokens, seedRunnerDist, testConfig, testStore, until } from "./helpers.ts";

const HOOKS = new URL("../hooks", import.meta.url).pathname;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** A controller with a real HTTP/WebSocket server, and agents that join it over a real socket. */
function controller(graceMs = 60) {
  const cfg = testConfig({ HOOKS_DIR: HOOKS });
  seedRunnerDist(cfg);
  const store = testStore();
  store.updateSettings({ globalMaxRunners: 4 });
  const p = store.universalProfile();
  store.updateProfile(p.id, { ...p, minStandby: 0, autoCommitCache: false });
  const exec = new FakeExec();
  const gfetch = new FakeFetch().on("POST", /generate-jitconfig/, () => jsonRes({ encoded_jit_config: "JIT-FOR-NODE" }));
  const logs = new LogBus();
  const gh = new GitHub(gfetch.fn, "https://api");
  const tokens = patTokens(store);
  const alerts: string[] = [];
  const alert = async (a: { title: string }) => alerts.push(a.title);
  const orch = new Orchestrator({ cfg, store, docker: new Docker(exec), gh, logs, exec, fetch: gfetch.fn, alert, tokens });
  const watcher = new Watcher({ store, gh, orch, logs, alert, tokens });
  const nodes = new NodeRegistry({ store, orch, logs, alert, version: "9.9.9", graceMs });
  // debug terminals (#20): a fake shell that echoes each input line back
  const shells: { cmd: string[]; input: string[]; killed: boolean }[] = [];
  const spawn: SpawnPty = (cmd, out) => {
    const s = { cmd, input: [] as string[], killed: false };
    shells.push(s);
    let exit: (c: number) => void = () => {};
    const done = new Promise<number>((r) => (exit = r));
    out("$ ");
    return { write: (x) => (s.input.push(x), out(`ran: ${x}`), x.trim() === "exit" && exit(0)), kill: () => ((s.killed = true), exit(137)), done };
  };
  const debug = new DebugSessions({ docker: new Docker(exec), dockerBin: "docker", cleanup: async () => {}, log: (l) => logs.publish("orchestrator", l), spawn });
  const terminals = new Terminals(debug, (e) => store.addAudit(e));
  const handle = createHandler({ cfg, store, orch, watcher, gh, docker: new Docker(exec), logs, exec, fetch: gfetch.fn, tokens: tokens as never, app: {} as never, nodes, debug, indexHtml: "", appJs: "", detected: null });
  const server = Bun.serve<NodeSocket["data"] | TermSocket["data"]>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => handle(req, { timeout: () => {}, upgrade: (r, o) => srv.upgrade(r, o), requestIP: (r) => srv.requestIP(r) }),
    websocket: websocketHandlers(nodes, terminals) as never,
  });
  cleanups.push(() => {
    nodes.stop();
    server.stop(true);
  });
  const cred = store.createCredential("c", "ghp_x");
  const target = store.createTarget({ kind: "repo", name: "o/r", profileId: p.id, credentialId: cred.id, maxConcurrency: 4, minWarm: 0, enabled: true });
  const url = `http://127.0.0.1:${server.port}`;
  return { cfg, store, exec, orch, nodes, logs, alerts, target, url, watcher, debug, shells };
}

function agent(url: string, token: string, opts: { allowedFlags?: string[]; arch?: string } = {}) {
  const cfg = testConfig({ HOOKS_DIR: HOOKS });
  seedRunnerDist(cfg);
  const exec = new FakeExec();
  const lines: string[] = [];
  const host = new LocalHost({ cfg, docker: new Docker(exec), exec, fetch: new FakeFetch().fn, log: (l) => lines.push(l), error: (m) => lines.push(m), arch: opts.arch ?? "x64" });
  const saved: string[] = [];
  const a = new Agent({ host, connect: wsConnect, url, token, saveSecret: (s) => saved.push(s), version: "9.9.9", allowedFlags: new Set(opts.allowedFlags ?? []), log: (l) => lines.push(l) });
  cleanups.push(() => a.stop());
  return { a, exec, cfg, saved, lines, host };
}

const runOf = (exec: FakeExec) => exec.find((c) => c[1] === "run" && c[2] === "-d");

describe("remote nodes end to end (#15)", () => {
  test("a second machine joins with one command and runs jobs", async () => {
    const c = controller();
    const { joinToken } = c.store.createNode({ name: "gpu-box", labels: ["gpu"], maxRunners: 2 });
    const n = agent(c.url, joinToken, { arch: "arm64" });
    n.a.start();
    await until(() => c.nodes.status()[0]!.online);
    // the join token was swapped for a node secret, which the agent keeps
    expect(n.saved[0]).toMatch(/^ghaarnode_/);
    expect(c.store.authenticateNode(joinToken)).toBeNull();
    expect(c.nodes.status()[0]).toMatchObject({ name: "gpu-box", online: true, version: "9.9.9", inventory: { arch: "arm64" }, runners: 0 });
    // capacity grows by the node's slots; it runs no standby by default (#17)
    expect(c.orch.counts().max).toBe(6);
    expect(c.orch.hostLabelSets()).toEqual([["x64"], ["arm64", "gpu"]]);
    // its machine size reaches the scheduler, for label-sized jobs (#53)
    expect(c.orch.hostById("gpu-box")!.cpus).toBe(c.nodes.status()[0]!.inventory!.cpus);
    expect(c.orch.hostById("gpu-box")!.memBytes).toBe(c.nodes.status()[0]!.inventory!.memBytes);
    expect(runOf(n.exec)).toHaveLength(0);

    // a job that needs gpu + arm64 can only go to the node
    const labels = ["self-hosted-autoscale", "gpu", "ARM64"];
    expect(await c.orch.dispatch(c.target, 7, undefined, undefined, labels)).toBe(true);
    await until(() => runOf(n.exec).length === 1);
    expect(runOf(c.exec)).toHaveLength(0);
    const r = [...c.orch.runners.values()][0]!;
    expect(r.node).toBe("gpu-box");
    // JIT handed over through the agent's own tmp dir, never via env
    expect(readFileSync(join(n.cfg.hostTmpDir, r.name, "tmp", ".jit"), "utf8")).toBe("JIT-FOR-NODE");
    expect(runOf(n.exec)[0]!.join(" ")).not.toContain("JIT-FOR-NODE");

    // logs and exit code stream back
    await until(() => n.exec.streams.has(r.name));
    n.exec.log(r.name, "Running job: build");
    await until(() => r.jobName === "build");
    n.exec.log(r.name, "Job build completed with result: Succeeded");
    await until(() => r.result === "Succeeded");
    n.exec.exit(r.name, 0);
    await until(() => c.store.listJobs()[0]?.status === "succeeded");
    expect(c.store.listJobs()[0]).toMatchObject({ jobName: "build", runner: r.name });
    await until(() => !existsSync(join(n.cfg.hostTmpDir, r.name)));
    expect(n.exec.find((x) => x[1] === "rm" && x.includes(r.name)).length).toBeGreaterThan(0);
    expect(c.orch.runners.size).toBe(0);
    // a job the node can't serve (no such label anywhere) isn't placed
    expect(await c.orch.dispatch(c.target, 8, undefined, undefined, ["self-hosted-autoscale", "tpu"])).toBe(false);
  });

  test("killing an agent mid-job is handled cleanly", async () => {
    const c = controller(40);
    const { joinToken } = c.store.createNode({ name: "box", maxRunners: 1 });
    const n = agent(c.url, joinToken);
    n.a.start();
    await until(() => c.nodes.status()[0]!.online);
    // fill the local host so the job goes to the node
    c.store.updateSettings({ globalMaxRunners: 1 });
    expect(await c.orch.dispatch(c.target, 1)).toBe(true);
    expect(await c.orch.dispatch(c.target, 2)).toBe(true);
    await until(() => runOf(n.exec).length === 1);
    const remote = [...c.orch.runners.values()].find((r) => r.node === "box")!;
    await until(() => n.exec.streams.has(remote.name));
    n.exec.log(remote.name, "Running job: test");
    await until(() => remote.jobName === "test");
    // node full: nothing more fits anywhere
    expect(await c.orch.dispatch(c.target, 3)).toBe(false);

    n.a.stop(); // the agent dies
    await until(() => !c.nodes.status()[0]!.online);
    expect(c.orch.counts().max).toBe(1); // not schedulable while away
    await until(() => c.store.listJobs().length === 1, 2000);
    expect(c.store.listJobs()[0]).toMatchObject({ runner: remote.name, status: "infra" });
    expect(c.alerts).toContain("Node offline: box");
    expect(c.alerts).toContain("Job hit an infrastructure failure: test");
    expect([...c.orch.runners.values()].map((r) => r.node)).toEqual(["local"]);
  });

  test("the agent endpoint needs a WebSocket upgrade and a valid token", async () => {
    const c = controller();
    const { joinToken } = c.store.createNode({ name: "x" });
    // a plain GET must not burn the join token
    expect((await fetch(`${c.url}/api/agent/ws`, { headers: { authorization: `Bearer ${joinToken}` } })).status).toBe(426);
    expect((await fetch(`${c.url}/api/agent/ws`, { headers: { upgrade: "websocket", connection: "upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", authorization: "Bearer ghaarjoin_nope" } })).status).toBe(401);
    expect(c.store.authenticateNode(joinToken)).not.toBeNull();
  });
});

describe("sized jobs on nodes (#53)", () => {
  test("node without free capacity is not picked for a sized job", () => {
    const req = (cpus: number, gb: number): PlacementRequest => ({ fits: () => true, need: { cpus, memBytes: gb * 1024 ** 3 } });
    const nodes: NodeView[] = [
      { id: "local", labels: ["x64"], online: true, used: 0, max: 4, cpus: 4, memBytes: 8 * 1024 ** 3 },
      { id: "big", labels: ["x64"], online: true, used: 0, max: 2, cpus: 32, memBytes: 128 * 1024 ** 3 },
      { id: "unknown", labels: ["x64"], online: true, used: 2, max: 2 },
    ];
    // too big for the controller → the big node; fits both → spread by free share as usual
    expect(schedule(nodes, req(16, 64)).node?.id).toBe("big");
    expect(schedule(nodes, req(2, 4)).node?.id).toBe("local");
    // the big node full → nowhere, and the reason says why
    const full = nodes.map((n) => (n.id === "big" ? { ...n, used: 2 } : n));
    expect(schedule(full, req(16, 64))).toEqual({ node: null, reason: "all 2 matching nodes are full" });
    expect(schedule(nodes.slice(0, 2), req(64, 0))).toEqual({ node: null, reason: "no node is big enough for 64 CPUs / any GB" });
    expect(schedule(nodes.slice(0, 2), req(0, 512)).node).toBeNull();
    // nodes of unknown size are not excluded (old agents)
    expect(schedule([{ ...nodes[2]!, used: 0 }], req(64, 512)).node?.id).toBe("unknown");
  });
});

describe("GPU labels on nodes (#72)", () => {
  test("node with GPUs gets the gpu label unless opted out", async () => {
    const c = controller();
    const { node, joinToken } = c.store.createNode({ name: "gpu-box", labels: [], maxRunners: 1 });
    const n = agent(c.url, joinToken);
    (n.host as any).gpus = [{ vendor: "nvidia", name: "RTX" }];
    n.a.start();
    await until(() => c.nodes.status()[0]!.online);
    expect(c.orch.hostById("gpu-box")!.labels).toEqual(expect.arrayContaining(["gpu", "gpu-nvidia"]));
    expect(c.nodes.status()[0]!.inventory!.gpus).toEqual([{ vendor: "nvidia", name: "RTX" }]);
    // opted out: only the node's own labels
    c.store.updateNode(node.id, { labels: [], maxRunners: 1, enabled: true, gpuLabels: false });
    c.nodes.refresh(node.id);
    await until(() => !c.orch.hostById("gpu-box")!.labels.includes("gpu"));
    expect(c.store.getNode(node.id)!.gpuLabels).toBe(false);
  });
});
