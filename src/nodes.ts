/**
 * Controller side of remote nodes (#15): the registry that authenticates agents, keeps one WebSocket per node,
 * watches heartbeats and turns a node that stays away into lost runners; and RemoteHost, which forwards the
 * RunnerHost operations to the agent.
 */
import { HEARTBEAT_MS, PROTOCOL_VERSION, type AgentMessage, type AgentOp, type ControllerMessage } from "./agent-protocol.ts";
import type { Alert } from "./alerts.ts";
import type { NodeRecord, Store } from "./db.ts";
import type { ContainerSpec, LineStream, RunnerHost } from "./host.ts";
import type { LogBus } from "./logs.ts";
import { gpuLabels } from "./gpu.ts";
import type { Orchestrator } from "./orchestrator.ts";

export class NodeOfflineError extends Error {
  constructor(m: string) {
    super(m);
  }
}

/** RunnerHost backed by an agent connection. Calls fail fast while the node is offline. */
export class RemoteHost implements RunnerHost {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private logCbs = new Map<string, (line: string) => void>();
  private waiters = new Map<string, (code: number) => void>();
  /** Exits that arrived before anyone waited. */
  private exits = new Map<string, number>();
  private send: ((m: ControllerMessage) => void) | null = null;

  constructor(
    readonly id: string,
    readonly arch: string,
  ) {}

  get connected(): boolean {
    return this.send !== null;
  }

  attach(send: (m: ControllerMessage) => void): void {
    this.send = send;
  }

  /** The socket went away: calls in flight fail; runners stay until the grace period decides. */
  detach(): void {
    this.send = null;
    for (const p of this.pending.values()) p.reject(new NodeOfflineError(`node ${this.id} is offline`));
    this.pending.clear();
  }

  /** The node is gone for good (or forgot these runners): their waits end with -1. */
  lose(names?: string[]): void {
    for (const [name, resolve] of [...this.waiters]) {
      if (names && !names.includes(name)) continue;
      this.waiters.delete(name);
      this.logCbs.delete(name);
      resolve(-1);
    }
  }

  /** After a reconnect: ask for the runners' logs and exits again (a watch sent before the drop may be lost). */
  rewatch(): void {
    for (const name of this.waiters.keys()) this.call({ op: "watch", name }).catch((e: Error) => !(e instanceof NodeOfflineError) && this.lose([name]));
  }

  /** Runners this host is waiting on. */
  watching(): string[] {
    return [...this.waiters.keys()];
  }

  private call<T>(op: AgentOp): Promise<T> {
    if (!this.send) return Promise.reject(new NodeOfflineError(`node ${this.id} is offline`));
    const id = ++this.seq;
    const send = this.send;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      send({ type: "req", id, ...op });
    });
  }

  onMessage(m: AgentMessage): void {
    if (m.type === "res") {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(m.error));
    } else if (m.type === "log") {
      this.logCbs.get(m.name)?.(m.line);
    } else if (m.type === "exit") {
      const w = this.waiters.get(m.name);
      this.logCbs.delete(m.name);
      if (!w) return void this.exits.set(m.name, m.code);
      this.waiters.delete(m.name);
      w(m.code);
    }
  }

  start(spec: ContainerSpec): Promise<{ fromCache: boolean }> {
    return this.call({ op: "start", spec });
  }
  writeJit(name: string, jit: string): Promise<void> {
    return this.call({ op: "writeJit", name, jit });
  }
  logs(name: string, onLine: (line: string) => void): LineStream {
    this.logCbs.set(name, onLine);
    // Only a refusal ends the runner; a dropped connection is for the grace period to decide.
    this.call({ op: "watch", name }).catch((e: Error) => !(e instanceof NodeOfflineError) && this.lose([name]));
    return { kill: () => void this.logCbs.delete(name) };
  }
  wait(name: string): Promise<number> {
    const early = this.exits.get(name);
    if (early !== undefined) {
      this.exits.delete(name);
      return Promise.resolve(early);
    }
    return new Promise((resolve) => this.waiters.set(name, resolve));
  }
  oomKilled(name: string): Promise<boolean> {
    return this.call({ op: "oomKilled", name });
  }
  reapSiblings(name: string): Promise<void> {
    return this.call({ op: "reapSiblings", name });
  }
  commitCache(name: string, ref: string, ttlDays: number): Promise<boolean> {
    return this.call({ op: "commitCache", name, ref, ttlDays });
  }
  async rm(names: string[]): Promise<void> {
    if (names.length) await this.call({ op: "rm", names });
  }
  cleanup(name: string): Promise<void> {
    return this.call({ op: "cleanup", name });
  }
  pull(image: string): Promise<void> {
    return this.call({ op: "pull", image });
  }
  hygiene(): Promise<void> {
    return this.call({ op: "hygiene" });
  }
}

/** The bits of a Bun ServerWebSocket the registry uses. */
export interface NodeSocket {
  data: { nodeId: number; secret?: string };
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}

interface Conn {
  ws: NodeSocket;
  node: NodeRecord;
  host: RemoteHost | null;
  lastMessageAt: number;
}

export interface NodeRegistryDeps {
  store: Store;
  orch: Orchestrator;
  logs: LogBus;
  alert: (a: Alert) => Promise<unknown>;
  version: string;
  now?: () => number;
  /** How long a node may be disconnected before its runners count as lost. */
  graceMs?: number;
}

export class NodeRegistry {
  private conns = new Map<number, Conn>();
  private hosts = new Map<number, RemoteHost>();
  private graceTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private now: () => number;
  private graceMs: number;

  constructor(private d: NodeRegistryDeps) {
    this.now = d.now ?? Date.now;
    this.graceMs = d.graceMs ?? 3 * HEARTBEAT_MS;
  }

  start(): void {
    this.timer ??= setInterval(this.checkHeartbeats.bind(this), HEARTBEAT_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.graceTimers.values()) clearTimeout(t);
    this.graceTimers.clear();
    // The server closes the sockets as it stops (closing them here too makes Bun's server.stop hang); agents
    // reconnect once the controller is back.
    this.conns.clear();
  }

  /** For the WebSocket upgrade: the node behind a bearer token (a join token is consumed here). */
  authenticate(authorization: string | null): NodeSocket["data"] | null {
    const token = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
    const auth = this.d.store.authenticateNode(token);
    if (!auth) return null;
    return { nodeId: auth.node.id, ...(auth.secret ? { secret: auth.secret } : {}) };
  }

  open(ws: NodeSocket): void {
    const node = this.d.store.getNode(ws.data.nodeId);
    if (!node) return ws.close(4004, "unknown node");
    // A second connection from the same node replaces the first (e.g. after a network blip).
    this.conns.get(node.id)?.ws.close(4000, "replaced by a newer connection");
    this.conns.set(node.id, { ws, node, host: null, lastMessageAt: this.now() });
    this.sendTo(ws, { type: "welcome", node: node.name, protocol: PROTOCOL_VERSION, ...(ws.data.secret ? { secret: ws.data.secret } : {}) });
    if (ws.data.secret) this.d.logs.publish("orchestrator", `[ghaar] node ${node.name} joined`);
  }

  private sendTo(ws: NodeSocket, m: ControllerMessage): void {
    ws.send(JSON.stringify(m));
  }

  message(ws: NodeSocket, raw: string): void {
    const c = this.conns.get(ws.data.nodeId);
    if (!c || c.ws !== ws) return;
    c.lastMessageAt = this.now();
    let m: AgentMessage;
    try {
      m = JSON.parse(raw);
    } catch {
      return ws.close(4400, "bad message");
    }
    if (m.type === "hello") return this.hello(c, m);
    if (m.type === "heartbeat") return this.d.store.nodeSeen(c.node.id, { inventory: m.inventory });
    c.host?.onMessage(m);
  }

  private hello(c: Conn, m: Extract<AgentMessage, { type: "hello" }>): void {
    if (m.protocol !== PROTOCOL_VERSION) {
      this.d.logs.publish("orchestrator", `[ghaar] error: node ${c.node.name} speaks protocol ${m.protocol}, this controller ${PROTOCOL_VERSION}; upgrade it`);
      return c.ws.close(4426, "protocol version mismatch");
    }
    if (m.version !== this.d.version) this.d.logs.publish("orchestrator", `[ghaar] node ${c.node.name} runs ghaar ${m.version}, the controller ${this.d.version}`);
    this.d.store.nodeSeen(c.node.id, { inventory: m.inventory, version: m.version });
    clearTimeout(this.graceTimers.get(c.node.id));
    this.graceTimers.delete(c.node.id);
    let host = this.hosts.get(c.node.id);
    if (!host || host.arch !== m.inventory.arch) {
      host = new RemoteHost(c.node.name, m.inventory.arch);
      this.hosts.set(c.node.id, host);
    }
    host.attach((msg) => this.sendTo(c.ws, msg));
    c.host = host;
    // Runners the agent no longer knows (it restarted) are gone; ones we already wrote off are removed there.
    const alive = new Set(m.runners);
    host.lose(host.watching().filter((n) => !alive.has(n)));
    host.rewatch();
    const ours = new Set(host.watching());
    const stale = m.runners.filter((n) => !ours.has(n));
    if (stale.length) {
      void host
        .rm(stale)
        .then(() => Promise.all(stale.map((n) => host.cleanup(n))))
        .catch((e: Error) => this.d.logs.publish("orchestrator", `[ghaar] error: removing stale runners on ${c.node.name}: ${e.message}`));
    }
    this.place(c.node, host, true);
    this.d.logs.publish("orchestrator", `[ghaar] node ${c.node.name} online (${m.inventory.arch}, ${m.inventory.cpus} CPUs)`);
  }

  private place(node: NodeRecord, host: RemoteHost, online: boolean): void {
    // its machine size, for label-sized jobs (#53); the stored record has the latest inventory
    const inv = this.d.store.listNodes().find((n) => n.id === node.id)?.inventory;
    // GPUs add `gpu` + `gpu-<vendor>` labels unless the node opted out (#72)
    const gpu = node.gpuLabels ? gpuLabels(inv?.gpus) : [];
    this.d.orch.setRemote({ host, max: node.maxRunners, labels: [...new Set([host.arch, ...node.labels, ...gpu])], online, standby: node.standby, ...(inv ? { cpus: inv.cpus, memBytes: inv.memBytes } : {}) });
  }

  close(ws: NodeSocket): void {
    const c = this.conns.get(ws.data.nodeId);
    if (!c || c.ws !== ws) return;
    this.conns.delete(c.node.id);
    const host = c.host;
    if (!host) return;
    host.detach();
    this.d.logs.publish("orchestrator", `[ghaar] node ${c.node.name} disconnected; waiting ${Math.round(this.graceMs / 1000)}s for it to come back`);
    // Not schedulable meanwhile; its runners keep going in case it reconnects.
    const placed = this.d.orch.hostById(host.id);
    if (placed) placed.online = false;
    this.graceTimers.set(
      c.node.id,
      setTimeout(() => this.lost(c.node.id, host), this.graceMs),
    );
  }

  private lost(nodeId: number, host: RemoteHost): void {
    this.graceTimers.delete(nodeId);
    this.d.orch.nodeLost(host.id);
    host.lose();
  }

  /** Closes connections that went silent (the agent heartbeats every HEARTBEAT_MS). */
  checkHeartbeats(): void {
    for (const c of [...this.conns.values()]) {
      if (this.now() - c.lastMessageAt > 3 * HEARTBEAT_MS) {
        c.ws.close(4408, "heartbeat timeout");
        this.close(c.ws);
      }
    }
  }

  /** Drops the node's connection (e.g. its secret was rotated); it may reconnect with a valid token. */
  kick(nodeId: number): void {
    const c = this.conns.get(nodeId);
    if (!c) return;
    c.ws.close(4401, "credentials rotated");
    this.close(c.ws);
  }

  /** After a UI edit or removal: re-place the node, or drop it. */
  refresh(nodeId: number): void {
    const node = this.d.store.getNode(nodeId);
    const c = this.conns.get(nodeId);
    const host = this.hosts.get(nodeId);
    if (!node || !node.enabled) {
      c?.ws.close(4403, "node removed or disabled");
      if (c) this.close(c.ws);
      clearTimeout(this.graceTimers.get(nodeId));
      this.graceTimers.delete(nodeId);
      if (host) {
        this.d.orch.removeRemote(host.id);
        host.lose();
      }
      this.hosts.delete(nodeId);
      return;
    }
    if (c && host) {
      c.node = node;
      this.place(node, host, host.connected);
    }
  }

  status(): (NodeRecord & { online: boolean; runners: number })[] {
    const runners = this.d.orch.status().runners;
    return this.d.store.listNodes().map((n) => ({ ...n, online: !!this.conns.get(n.id)?.host, runners: runners.filter((r) => r.node === n.name).length }));
  }
}
