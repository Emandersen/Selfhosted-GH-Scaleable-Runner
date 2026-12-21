/**
 * Egress audit DNS helper (#61). Runs in its own container on the host network (`ghaar_egress_dns`), sharing
 * $DATA_DIR/egress with GHAAR. It answers DNS on every address listed in map.json (one loopback address per audited
 * runner, plus the bridge gateway for sibling containers), forwards each query upstream unchanged, and appends one
 * JSON line per lookup to log.jsonl: { ts, local, src, name, type }. It never refuses a lookup.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { forward } from "./egress.ts";

export interface EgressMap {
  /** loopback address → runner name */
  runners: Record<string, string>;
  /** Address siblings use (the Docker bridge gateway); queries there are attributed by source IP. */
  siblingDns: string | null;
}

interface Bound {
  close(): void;
}

export interface HelperDeps {
  dir: string;
  port: number;
  /** Binds a UDP socket; `reply` sends an answer back to the asker. */
  bind: (ip: string, port: number, onQuery: (msg: Uint8Array, reply: (out: Uint8Array) => void, srcIp: string) => void) => Promise<Bound>;
  upstream: (q: Uint8Array) => Promise<Uint8Array>;
  now?: () => number;
  log?: (line: string) => void;
}

export class EgressHelper {
  private bound = new Map<string, Bound>();
  private now: () => number;

  constructor(private d: HelperDeps) {
    this.now = d.now ?? Date.now;
  }

  readMap(): EgressMap {
    const f = join(this.d.dir, "map.json");
    try {
      return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as EgressMap) : { runners: {}, siblingDns: null };
    } catch {
      return { runners: {}, siblingDns: null }; // half-written: next sync picks it up
    }
  }

  /** Binds addresses that appeared in map.json, releases ones that went away. */
  async sync(): Promise<void> {
    const m = this.readMap();
    const want = new Set([...Object.keys(m.runners), ...(m.siblingDns ? [m.siblingDns] : [])]);
    for (const [ip, b] of this.bound) {
      if (!want.has(ip)) {
        b.close();
        this.bound.delete(ip);
      }
    }
    for (const ip of want) {
      if (this.bound.has(ip)) continue;
      try {
        this.bound.set(ip, await this.d.bind(ip, this.d.port, (msg, reply, src) => void this.answer(ip, msg, reply, src)));
      } catch (e) {
        this.d.log?.(`egress-helper: cannot bind ${ip}:${this.d.port}: ${(e as Error).message}`);
      }
    }
  }

  addresses(): string[] {
    return [...this.bound.keys()];
  }

  async answer(local: string, msg: Uint8Array, reply: (out: Uint8Array) => void, src: string): Promise<void> {
    const out = await forward(msg, this.d.upstream, (q) => appendFileSync(join(this.d.dir, "log.jsonl"), `${JSON.stringify({ ts: this.now(), local, src, name: q.name, type: q.type })}\n`));
    reply(out);
  }

  close(): void {
    for (const b of this.bound.values()) b.close();
    this.bound.clear();
  }
}

/** First IPv4 nameserver in a resolv.conf that isn't one of ours (127.53.*). */
export function upstreamFrom(resolvConf: string): string | null {
  for (const line of resolvConf.split("\n")) {
    const m = /^\s*nameserver\s+(\d+\.\d+\.\d+\.\d+)\s*$/.exec(line);
    if (m && !m[1]!.startsWith("127.53.")) return m[1]!;
  }
  return null;
}

/** Real UDP via Bun. */
export async function bunBind(ip: string, port: number, onQuery: (msg: Uint8Array, reply: (out: Uint8Array) => void, srcIp: string) => void): Promise<Bound> {
  const sock = await Bun.udpSocket({
    hostname: ip,
    port,
    socket: {
      data(s, buf, srcPort, srcAddr) {
        onQuery(new Uint8Array(buf), (out) => void s.send(out, srcPort, srcAddr), srcAddr);
      },
    },
  });
  return { close: () => sock.close() };
}

/** One query to an upstream resolver over UDP, with a timeout. */
export function udpUpstream(server: string, port = 53, timeoutMs = 3000): (q: Uint8Array) => Promise<Uint8Array> {
  return async (q) => {
    const { promise: answer, resolve, reject } = Promise.withResolvers<Uint8Array>();
    // ICMP port-unreachable surfaces as an error on the socket: the lookup fails (→ SERVFAIL), nothing throws
    const sock = await Bun.udpSocket({ socket: { data: (_s, buf) => resolve(new Uint8Array(buf)), error: (_s, e) => reject(e) } });
    try {
      sock.send(q, port, server);
      return await Promise.race([answer, Bun.sleep(timeoutMs).then(() => Promise.reject(new Error("upstream timeout")))]);
    } finally {
      sock.close();
    }
  };
}

/** `bun src/egress-helper.ts [dir] [port] [resolv.conf]`: serve until killed. */
export async function main(argv: string[], log: (l: string) => void = console.log): Promise<{ helper: EgressHelper; stop: () => void }> {
  const dir = argv[0] ?? "/egress";
  const port = Number(argv[1] ?? 53);
  const server = upstreamFrom(readFileSync(argv[2] ?? "/etc/resolv.conf", "utf8")) ?? "1.1.1.1";
  const helper = new EgressHelper({ dir, port, bind: bunBind, upstream: udpUpstream(server), log });
  await helper.sync();
  const timer = setInterval(helper.sync.bind(helper), 1000);
  log(`egress-helper: forwarding to ${server}, watching ${dir}/map.json`);
  return { helper, stop: () => (clearInterval(timer), helper.close()) };
}

if (import.meta.main) void main(process.argv.slice(2));
