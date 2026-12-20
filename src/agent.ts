/**
 * `ghaar agent` (#15): runs runner containers on this machine for a controller elsewhere. It dials out to the
 * controller over one WebSocket, executes the controller's requests on a LocalHost, streams logs and exit codes,
 * and heartbeats. It never holds GitHub credentials: active runners arrive with their JIT config.
 */
import { HEARTBEAT_MS, PROTOCOL_VERSION, type AgentMessage, type AgentOp, type ControllerMessage } from "./agent-protocol.ts";
import type { ContainerSpec, HostInventory, RunnerHost } from "./host.ts";
import { shellSplit } from "./shared.ts";

export interface AgentConnection {
  send(data: string): void;
  close(): void;
}

export interface ConnectHandlers {
  open(): void;
  message(data: string): void;
  close(code: number, reason: string): void;
}

export type Connect = (url: string, token: string, h: ConnectHandlers) => AgentConnection;

export interface AgentDeps {
  host: RunnerHost & { inventory(): HostInventory };
  connect: Connect;
  /** Controller base URL (http/https; the agent connects to its /api/agent/ws). */
  url: string;
  /** Join token or node secret. */
  token: string;
  /** Persist the node secret handed out on join (the join token is single-use). */
  saveSecret: (secret: string) => void;
  version: string;
  /** `docker run` flags profiles may add on this machine (e.g. --device); anything else is refused. */
  allowedFlags: Set<string>;
  log: (line: string) => void;
  setInterval?: typeof setInterval;
  setTimeout?: typeof setTimeout;
}

/** Close codes after which reconnecting is pointless. */
const FATAL_CLOSE = new Set([4004, 4403, 4426]);
const MAX_BACKOFF_MS = 30_000;

export class SecurityError extends Error {
  constructor(m: string) {
    super(m);
  }
}

/** Refuses extra `docker run` flags that this machine hasn't allowed (the controller is not trusted blindly). */
export function checkFlags(extraFlags: string, allowed: Set<string>): void {
  for (const tok of shellSplit(extraFlags)) {
    if (!tok.startsWith("-")) continue;
    const flag = tok.split("=")[0]!;
    if (!allowed.has(flag)) throw new SecurityError(`docker flag ${flag} is not allowed on this node (GHAAR_AGENT_ALLOWED_FLAGS)`);
  }
}

/** ws(s):// URL of the controller's agent endpoint. */
export function agentUrl(base: string): string {
  return `${base.replace(/\/+$/, "").replace(/^http/, "ws")}/api/agent/ws`;
}

export class Agent {
  /** Containers being watched (reported in hello so the controller can reconcile after a reconnect). */
  readonly runners = new Set<string>();
  private conn: AgentConnection | null = null;
  private ready = false;
  /** Events produced while disconnected, sent after the next welcome. */
  private queue: AgentMessage[] = [];
  private token: string;
  private backoff = 1000;
  private stopped = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private setInterval: typeof setInterval;
  private setTimeout: typeof setTimeout;

  constructor(private d: AgentDeps) {
    this.token = d.token;
    this.setInterval = d.setInterval ?? setInterval;
    this.setTimeout = d.setTimeout ?? setTimeout;
  }

  start(): void {
    this.stopped = false;
    this.connectNow();
    this.heartbeat ??= this.setInterval(() => this.ready && this.send({ type: "heartbeat", inventory: this.d.host.inventory() }), HEARTBEAT_MS);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.heartbeat ?? undefined);
    this.heartbeat = null;
    this.conn?.close();
  }

  private connectNow(): void {
    this.ready = false;
    this.conn = this.d.connect(agentUrl(this.d.url), this.token, {
      open: () => {
        this.backoff = 1000;
      },
      message: (data) => void this.onMessage(data),
      close: (code, reason) => this.onClose(code, reason),
    });
  }

  private onClose(code: number, reason: string): void {
    this.ready = false;
    this.conn = null;
    if (this.stopped) return;
    if (FATAL_CLOSE.has(code)) {
      this.d.log(`[ghaar-agent] controller refused this node (${code} ${reason}); not reconnecting`);
      return this.stop();
    }
    this.d.log(`[ghaar-agent] disconnected (${code}${reason ? ` ${reason}` : ""}); retrying in ${this.backoff / 1000}s`);
    this.setTimeout(() => !this.stopped && this.connectNow(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  private send(m: AgentMessage): void {
    if (this.ready && this.conn) this.conn.send(JSON.stringify(m));
    else if (m.type === "log" || m.type === "exit") this.queue.push(m);
  }

  async onMessage(data: string): Promise<void> {
    const m = JSON.parse(data) as ControllerMessage;
    if (m.type === "welcome") {
      if (m.secret) {
        this.d.saveSecret(m.secret);
        this.token = m.secret;
        this.d.log(`[ghaar-agent] joined as ${m.node}; node secret saved`);
      }
      this.ready = true;
      this.send({ type: "hello", protocol: PROTOCOL_VERSION, version: this.d.version, inventory: this.d.host.inventory(), runners: [...this.runners] });
      for (const q of this.queue.splice(0)) this.send(q);
      this.d.log(`[ghaar-agent] connected to ${this.d.url} as ${m.node}`);
      return;
    }
    try {
      this.send({ type: "res", id: m.id, ok: true, result: await this.run(m) });
    } catch (e) {
      this.send({ type: "res", id: m.id, ok: false, error: (e as Error).message });
    }
  }

  /** Executes one controller request on this machine. */
  async run(op: AgentOp): Promise<unknown> {
    const h = this.d.host;
    switch (op.op) {
      case "start":
        return this.startRunner(op.spec);
      case "writeJit":
        return h.writeJit(op.name, op.jit);
      case "watch":
        return this.watch(op.name);
      case "oomKilled":
        return h.oomKilled(op.name);
      case "reapSiblings":
        return h.reapSiblings(op.name);
      case "commitCache":
        return h.commitCache(op.name, op.ref, op.ttlDays);
      case "rm":
        return h.rm(op.names);
      case "cleanup":
        return h.cleanup(op.name);
      case "pull":
        return h.pull(op.image);
      case "hygiene":
        return h.hygiene();
      default:
        throw new Error(`unknown op ${(op as { op: string }).op}`);
    }
  }

  private startRunner(spec: ContainerSpec): Promise<{ fromCache: boolean }> {
    if (!/^ghaar-[a-z0-9]+$/.test(spec.name)) throw new SecurityError(`refusing container name ${spec.name}`);
    checkFlags(spec.extraFlags, this.d.allowedFlags);
    return this.d.host.start(spec);
  }

  /** Streams a runner's log lines and, when it exits, its exit code. */
  private watch(name: string): void {
    if (this.runners.has(name)) return;
    this.runners.add(name);
    const logs = this.d.host.logs(name, (line) => this.send({ type: "log", name, line }));
    void this.d.host.wait(name).then((code) => {
      logs.kill();
      this.runners.delete(name);
      this.send({ type: "exit", name, code });
    });
  }
}

/** Bun's WebSocket client with the bearer token in the upgrade request. */
export const wsConnect: Connect = (url, token, h) => {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
  ws.onopen = () => h.open();
  ws.onmessage = (ev) => h.message(String(ev.data));
  ws.onclose = (ev) => h.close(ev.code, ev.reason);
  return { send: (d) => ws.send(d), close: () => ws.close() };
};
