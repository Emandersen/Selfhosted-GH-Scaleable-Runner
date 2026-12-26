/**
 * `ghaar` CLI (#48): status, logs, drain/resume/kill-all, doctor, jobs — over the same HTTP API as the web UI,
 * authenticated with an API token (Settings → API tokens). GHAAR_URL / GHAAR_TOKEN or --url / --token.
 */
import type { FetchFn } from "./github.ts";

export interface CliDeps {
  fetch: FetchFn;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  /** Standard input as lines (`ghaar mcp`). */
  lines?: AsyncIterable<string>;
}

const USAGE = `usage: ghaar [--url URL] [--token TOKEN] <command>

commands:
  status              capacity, runners, polling and webhook health
  jobs [N]            last N finished jobs (default 20)
  logs [-f] [RUNNER]  recent log lines; -f keeps following
  drain | resume      stop / restart taking new jobs
  kill-all            remove every runner right away
  prepull             pull every profile's image now
  doctor              host checks
  mcp                 MCP server on stdio (for AI assistants), proxied to this orchestrator

GHAAR_URL (default http://127.0.0.1:8080) and GHAAR_TOKEN (Settings → API tokens) work instead of the flags.`;

export class CliError extends Error {
  constructor(m: string) {
    super(m);
  }
}

type Json = Record<string, any>;

const ago = (ts: number | null, now: number) => (ts ? `${Math.max(0, Math.round((now - ts) / 1000))}s ago` : "never");
const logLine = (l: Json) => `${new Date(l.ts).toISOString().slice(11, 19)} ${l.runner} ${l.line}`;

export async function runCli(argv: string[], d: CliDeps, now = Date.now()): Promise<number> {
  const args = [...argv];
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (v === undefined) throw new CliError(`${name} needs a value`);
    args.splice(i, 2);
    return v;
  };
  try {
    const base = (flag("--url") ?? d.env.GHAAR_URL ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
    const token = flag("--token") ?? d.env.GHAAR_TOKEN;
    const follow = args.includes("-f");
    const [cmd, arg] = args.filter((a) => a !== "-f");
    if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
      d.out(USAGE);
      return cmd ? 0 : 2;
    }
    if (!token) throw new CliError("no API token: create one in Settings → API tokens, then set GHAAR_TOKEN or pass --token");

    const call = async (method: string, path: string): Promise<Response> => {
      let res: Response;
      try {
        res = await d.fetch(`${base}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "Content-Type": "application/json" }) },
          ...(method === "GET" ? {} : { body: "{}" }),
        });
      } catch (e) {
        throw new CliError(`cannot reach ${base}: ${(e as Error).message}`);
      }
      if (res.status === 401) throw new CliError("unauthorized: the API token is wrong or was revoked");
      if (!res.ok) throw new CliError(((await res.json().catch(() => ({}))) as Json).error ?? `HTTP ${res.status}`);
      return res;
    };
    const get = async (path: string): Promise<any> => (await call("GET", path)).json();
    const post = async (path: string): Promise<any> => (await call("POST", path)).json();

    switch (cmd) {
      case "status": {
        const s = await get("/api/status");
        const c = s.capacity;
        d.out(`${s.draining ? "DRAINING" : s.watcher.running ? "polling" : "paused"} · ${c.active} active · ${c.standby} standby / ${c.max} · last poll ${ago(s.watcher.lastPollAt, now)} · webhooks ${s.watcher.webhook?.healthy ? "ok" : "off"}`);
        if (s.queueWait?.n) d.out(`queue wait (24h, ${s.queueWait.n} jobs): p50 ${Math.round(s.queueWait.p50)}s · p95 ${Math.round(s.queueWait.p95)}s`);
        if (s.maintenance) d.out(`maintenance ${s.maintenance.phase}: ${new Date(s.maintenance.start).toISOString()} → ${new Date(s.maintenance.end).toISOString()}`);
        for (const r of s.runners) d.out(`  ${r.name}  ${r.kind.padEnd(7)}  ${r.profile}${r.target ? `  ${r.target}` : ""}${r.jobName ? ` › ${r.jobName}` : ""}`);
        if (s.lastError) d.out(`error: ${s.lastError}`);
        if (s.watcher.lastError) d.out(`watcher: ${s.watcher.lastError}`);
        return 0;
      }
      case "jobs": {
        const n = Number(arg ?? 20);
        if (!Number.isInteger(n) || n < 1 || n > 100) throw new CliError("jobs: N must be 1-100");
        for (const j of await get(`/api/jobs?limit=${n}`)) d.out(`${new Date(j.finishedAt).toISOString().slice(0, 16)}  ${j.status.padEnd(9)}  ${String(j.durationSec).padStart(5)}s  ${j.target} › ${j.jobName}`);
        return 0;
      }
      case "logs": {
        const q = new URLSearchParams({ ...(arg ? { runner: arg } : {}), ...(follow ? {} : { once: "1" }) }).toString();
        const res = await call("GET", `/api/logs/stream${q ? `?${q}` : ""}`);
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = "";
        // Ends when the server closes the stream (immediately after the replay without -f).
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          buf += dec.decode(r.value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const ev = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (ev.startsWith("data: ")) d.out(logLine(JSON.parse(ev.slice(6))));
          }
        }
        return 0;
      }
      case "drain":
      case "resume":
      case "kill-all":
      case "prepull":
        await post(`/api/actions/${cmd}`);
        d.out({ drain: "draining: no new jobs; idle standbys removed", resume: "resumed", "kill-all": "all runners killed", prepull: "pulling profile images (see `ghaar logs -f`)" }[cmd]);
        return 0;
      case "mcp": {
        // Each JSON-RPC line goes to /api/mcp; replies (not notifications) come back on stdout (#85).
        for await (const line of d.lines ?? []) {
          if (!line.trim()) continue;
          let res: Response;
          try {
            res = await d.fetch(`${base}/api/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: line });
          } catch (e) {
            d.out(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `cannot reach ${base}: ${(e as Error).message}` } }));
            continue;
          }
          if (res.status !== 202) d.out(await res.text());
        }
        return 0;
      }
      case "doctor": {
        const checks: Json[] = await get("/api/doctor");
        for (const c of checks) d.out(`${{ ok: "✔", warn: "!", fail: "✖" }[c.status as string] ?? "?"} ${c.name}: ${c.detail}`);
        return checks.some((c) => c.status === "fail") ? 1 : 0;
      }
      default:
        throw new CliError(`unknown command "${cmd}"\n\n${USAGE}`);
    }
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    d.out(`ghaar: ${e.message}`);
    return 1;
  }
}
