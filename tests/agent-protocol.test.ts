import { describe, expect, test } from "bun:test";
import type { AgentMessage, ControllerMessage } from "../src/agent-protocol.ts";
import { Docker } from "../src/docker.ts";
import { GitHub } from "../src/github.ts";
import type { HostInventory } from "../src/host.ts";
import { LogBus } from "../src/logs.ts";
import { NodeOfflineError, NodeRegistry, RemoteHost, type NodeSocket } from "../src/nodes.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { FakeExec, FakeFetch, patTokens, seedRunnerDist, testConfig, testStore } from "./helpers.ts";

const INV: HostInventory = { arch: "x64", cpus: 8, memBytes: 16e9, diskFreeBytes: 1e11, runnerVersion: "2.330.0" };

class FakeSocket implements NodeSocket {
  sent: ControllerMessage[] = [];
  closed: [number | undefined, string | undefined] | null = null;
  constructor(public data: NodeSocket["data"]) {}
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close(code?: number, reason?: string) {
    this.closed = [code, reason];
  }
  reqs() {
    return this.sent.filter((m) => m.type === "req") as Extract<ControllerMessage, { type: "req" }>[];
  }
}

function setup(graceMs = 1000) {
  let now = 1_000_000;
  const cfg = testConfig();
  seedRunnerDist(cfg);
  const store = testStore(() => now);
  const logs = new LogBus();
  const alerts: string[] = [];
  const alert = async (a: { title: string }) => alerts.push(a.title);
  const exec = new FakeExec();
  const orch = new Orchestrator({ cfg, store, docker: new Docker(exec), gh: new GitHub(new FakeFetch().fn), logs, exec, fetch: new FakeFetch().fn, alert, tokens: patTokens(store), now: () => now });
  const reg = new NodeRegistry({ store, orch, logs, alert, version: "1.0.0", now: () => now, graceMs });
  /** Joins with a fresh token over a fake socket and says hello. */
  const join = (name = "n1", hello: Partial<Extract<AgentMessage, { type: "hello" }>> = {}) => {
    const { node, joinToken } = store.createNode({ name });
    const data = reg.authenticate(`Bearer ${joinToken}`)!;
    const ws = new FakeSocket(data);
    reg.open(ws);
    say(ws, { type: "hello", protocol: 1, version: "1.0.0", inventory: INV, runners: [], ...hello });
    return { ws, node, joinToken, data };
  };
  const say = (ws: NodeSocket, m: AgentMessage | Record<string, unknown>) => reg.message(ws, JSON.stringify(m));
  return { store, logs, alerts, orch, reg, join, say, advance: (ms: number) => (now += ms) };
}

describe("agent protocol (#15)", () => {
  test("join with one-time token; replay rejected; heartbeat timeout marks node offline", () => {
    const c = setup();
    const { ws, joinToken } = c.join();
    const { secret: handedOut, ...welcome } = ws.sent[0] as { secret: string };
    expect(welcome).toEqual({ type: "welcome", node: "n1", protocol: 1 });
    expect(handedOut).toMatch(/^ghaarnode_/);
    expect(c.reg.authenticate(`Bearer ${joinToken}`)).toBeNull(); // replay
    expect(c.reg.authenticate(null)).toBeNull();
    expect(c.reg.authenticate("Basic x")).toBeNull();
    // the secret works from now on, and no new secret is handed out
    const secret = (ws.sent[0] as { secret: string }).secret;
    const again = c.reg.authenticate(`Bearer ${secret}`)!;
    expect(again.secret).toBeUndefined();
    expect(c.reg.status()[0]).toMatchObject({ online: true, version: "1.0.0", inventory: INV, joinPending: false });
    expect(c.logs.recent().some((l) => l.line.includes("node n1 joined"))).toBe(true);
    // heartbeats keep it alive
    c.advance(25_000);
    c.say(ws, { type: "heartbeat", inventory: { ...INV, cpus: 16 } });
    c.advance(10_000);
    c.reg.checkHeartbeats();
    expect(ws.closed).toBeNull();
    expect(c.store.listNodes()[0]!.inventory!.cpus).toBe(16);
    // silence for 3 heartbeats → closed and offline
    c.advance(31_000);
    c.reg.checkHeartbeats();
    expect(ws.closed).toEqual([4408, "heartbeat timeout"]);
    expect(c.reg.status()[0]!.online).toBe(false);
    expect(c.orch.counts().max).toBe(4);
  });

  test("expired and disabled join tokens are refused", () => {
    const c = setup();
    const { joinToken } = c.store.createNode({ name: "late" });
    c.advance(25 * 3600_000);
    expect(c.reg.authenticate(`Bearer ${joinToken}`)).toBeNull();
    const n = c.store.createNode({ name: "off" });
    c.store.updateNode(n.node.id, { labels: [], maxRunners: 1, enabled: false });
    expect(c.reg.authenticate(`Bearer ${n.joinToken}`)).toBeNull();
    // re-join: a new token, the old secret stops working
    const j = c.join("re");
    const secret = (j.ws.sent[0] as { secret: string }).secret;
    const token = c.store.rejoinNode(j.node.id)!;
    expect(c.store.rejoinNode(999)).toBeNull();
    expect(c.reg.authenticate(`Bearer ${secret}`)).toBeNull();
    expect(c.reg.authenticate(`Bearer ${token}`)).not.toBeNull();
  });

  test("protocol mismatch, bad JSON, unknown and replaced connections", () => {
    const c = setup();
    const { ws, data } = c.join("a", { protocol: 99 } as never);
    expect(ws.closed).toEqual([4426, "protocol version mismatch"]);
    expect(c.logs.recent().at(-1)!.line).toContain("speaks protocol 99");
    // version skew is only a warning
    const b = c.join("b", { version: "0.9.0" });
    expect(b.ws.closed).toBeNull();
    expect(c.logs.recent().some((l) => l.line.includes("runs ghaar 0.9.0, the controller 1.0.0"))).toBe(true);
    // a second socket for the same node replaces the first
    const ws2 = new FakeSocket(b.data);
    c.reg.open(ws2);
    expect(b.ws.closed).toEqual([4000, "replaced by a newer connection"]);
    c.reg.message(b.ws, "{}"); // stale socket: ignored
    c.reg.close(b.ws); // ignored too
    c.reg.message(ws2, "not json");
    expect(ws2.closed).toEqual([4400, "bad message"]);
    // node deleted between auth and open
    const ghost = new FakeSocket({ nodeId: 999 });
    c.reg.open(ghost);
    expect(ghost.closed).toEqual([4004, "unknown node"]);
    c.reg.message(ghost, "{}");
    // messages before hello (no host yet) are ignored; closing before hello needs no grace
    const ws3 = new FakeSocket(data);
    c.reg.open(ws3);
    c.say(ws3, { type: "log", name: "x", line: "y" });
    c.reg.close(ws3);
  });

  test("a short disconnect keeps runners; a long one loses them; a reconnect reconciles leftovers", async () => {
    const c = setup(1000);
    const { ws, data, node } = c.join("n");
    const host = c.orch.hostById("n")!.host as RemoteHost;
    // two runners watched on the node
    const waits = [host.wait("ghaar-a"), host.wait("ghaar-b")];
    host.logs("ghaar-a", () => {});
    expect(host.watching()).toEqual(["ghaar-a", "ghaar-b"]);
    const pending = host.pull("img");
    c.reg.close(ws);
    expect(pending).rejects.toBeInstanceOf(NodeOfflineError);
    expect(c.orch.hostById("n")!.online).toBe(false);
    expect(host.pull("img")).rejects.toThrow("node n is offline");
    // back within the grace period, still running ghaar-a only (ghaar-b died while away) and an unknown ghaar-z
    const ws2 = new FakeSocket({ nodeId: node.id });
    c.reg.open(ws2);
    c.say(ws2, { type: "hello", protocol: 1, version: "1.0.0", inventory: INV, runners: ["ghaar-a", "ghaar-z"] });
    expect(await waits[1]).toBe(-1);
    expect(host.watching()).toEqual(["ghaar-a"]);
    expect(c.orch.hostById("n")!.online).toBe(true);
    // the surviving runner is watched again on the new connection; a refusal there ends it
    const rewatch = ws2.reqs().find((r) => r.op === "watch")!;
    expect(rewatch).toMatchObject({ name: "ghaar-a" });
    // the controller removes ghaar-z there (rm, then cleanup)
    await Bun.sleep(1);
    const rm = ws2.reqs().find((r) => r.op === "rm")!;
    expect(rm).toMatchObject({ op: "rm", names: ["ghaar-z"] });
    c.say(ws2, { type: "res", id: rm.id, ok: true });
    await Bun.sleep(1);
    const cl = ws2.reqs().find((r) => r.op === "cleanup")!;
    c.say(ws2, { type: "res", id: cl.id, ok: false, error: "disk gone" });
    await Bun.sleep(1);
    expect(c.logs.recent().at(-1)!.line).toContain("removing stale runners on n: disk gone");
    // exits that arrive before anyone waits are kept
    c.say(ws2, { type: "exit", name: "ghaar-early", code: 3 });
    expect(await host.wait("ghaar-early")).toBe(3);
    c.say(ws2, { type: "res", id: 12345, ok: true }); // unknown request: ignored
    // now away for longer than the grace period
    c.reg.close(ws2);
    await Bun.sleep(1100);
    expect(await waits[0]).toBe(-1);
    void data;
  });

  test("an agent that comes back with another arch gets a fresh host; kick and refresh", async () => {
    const c = setup();
    const { ws, node } = c.join("n");
    const first = c.orch.hostById("n")!.host;
    c.reg.close(ws);
    const ws2 = new FakeSocket({ nodeId: node.id });
    c.reg.open(ws2);
    c.say(ws2, { type: "hello", protocol: 1, version: "1.0.0", inventory: { ...INV, arch: "arm64" }, runners: [] });
    expect(c.orch.hostById("n")!.host).not.toBe(first);
    expect(c.orch.hostById("n")!.labels).toEqual(["arm64"]);
    // edits re-place it
    c.store.updateNode(node.id, { labels: ["gpu"], maxRunners: 5, enabled: true });
    c.reg.refresh(node.id);
    expect(c.orch.hostById("n")).toMatchObject({ max: 5, labels: ["arm64", "gpu"], online: true });
    // kick: rotated credentials drop the connection
    c.reg.kick(node.id);
    expect(ws2.closed).toEqual([4401, "credentials rotated"]);
    c.reg.kick(node.id); // not connected: nothing to do
    c.reg.refresh(node.id); // edit while offline: no connection to update
    // disable: removed from placement altogether
    c.store.updateNode(node.id, { labels: [], maxRunners: 1, enabled: false });
    c.reg.refresh(node.id);
    expect(c.orch.hostById("n")).toBeUndefined();
    // deleting a node that never connected
    const other = c.store.createNode({ name: "other" });
    c.store.deleteNode(other.node.id);
    c.store.createNode({ name: "vm-9" });
    c.store.deleteNodeByName("vm-9"); // Proxmox VMs are removed by name (#91)
    expect(c.store.listNodes().some((n) => n.name === "vm-9")).toBe(false);
    c.reg.refresh(other.node.id);
    // and a connected one
    const j = c.join("live");
    c.store.deleteNode(j.node.id);
    c.reg.refresh(j.node.id);
    expect(j.ws.closed).toEqual([4403, "node removed or disabled"]);
    c.reg.start();
    c.reg.start();
    c.reg.stop();
  });
});

describe("RemoteHost (#15)", () => {
  test("forwards every operation and maps responses", async () => {
    const sent: Extract<ControllerMessage, { type: "req" }>[] = [];
    const h = new RemoteHost("n", "x64");
    expect(h.connected).toBe(false);
    h.attach((m) => sent.push(m as never));
    const reply = (result?: unknown) => h.onMessage({ type: "res", id: sent.at(-1)!.id, ok: true, result });
    const spec = { name: "ghaar-a", kind: "active" as const, profileId: 1, image: "i", useCache: false, cacheRef: "r", cacheTtlDays: 7, entrypoint: "", extraFlags: "" };
    const ops: [Promise<unknown>, unknown][] = [];
    ops.push([h.start(spec), { fromCache: false }]);
    reply({ fromCache: false });
    ops.push([h.writeJit("ghaar-a", "J"), undefined]);
    reply();
    ops.push([h.oomKilled("ghaar-a"), true]);
    reply(true);
    ops.push([h.reapSiblings("ghaar-a"), undefined]);
    reply();
    ops.push([h.commitCache("ghaar-a", "r", 7), true]);
    reply(true);
    ops.push([h.rm(["ghaar-a"]), undefined]);
    reply();
    ops.push([h.cleanup("ghaar-a"), undefined]);
    reply();
    ops.push([h.hygiene(), undefined]);
    reply();
    for (const [p, v] of ops) expect(await p).toEqual(v as never);
    expect(sent.map((m) => m.op)).toEqual(["start", "writeJit", "oomKilled", "reapSiblings", "commitCache", "rm", "cleanup", "hygiene"]);
    await h.rm([]); // nothing to send
    expect(sent).toHaveLength(8);
    // logs + exit; kill stops forwarding
    const lines: string[] = [];
    const ls = h.logs("ghaar-b", (l) => lines.push(l));
    h.onMessage({ type: "res", id: sent.at(-1)!.id, ok: true });
    h.onMessage({ type: "log", name: "ghaar-b", line: "one" });
    ls.kill();
    h.onMessage({ type: "log", name: "ghaar-b", line: "two" });
    expect(lines).toEqual(["one"]);
    // a watch the agent refuses ends the runner
    const w = h.wait("ghaar-c");
    h.logs("ghaar-c", () => {});
    h.onMessage({ type: "res", id: sent.at(-1)!.id, ok: false, error: "no such container" });
    expect(await w).toBe(-1);
    // agent errors become rejections
    const bad = h.pull("x");
    h.onMessage({ type: "res", id: sent.at(-1)!.id, ok: false, error: "pull denied" });
    expect(bad).rejects.toThrow("pull denied");
  });
});
