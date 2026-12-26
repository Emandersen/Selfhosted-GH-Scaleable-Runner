import { describe, expect, test } from "bun:test";
import { runCli } from "../src/cli.ts";
import { Docker } from "../src/docker.ts";
import { GitHubApp, Tokens } from "../src/github-app.ts";
import { GitHub, type FetchFn } from "../src/github.ts";
import { LogBus } from "../src/logs.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { createHandler } from "../src/server.ts";
import { Watcher } from "../src/watcher.ts";
import { FakeExec, FakeFetch, seedRunnerDist, testConfig, testStore } from "./helpers.ts";

const HOOKS = new URL("../hooks", import.meta.url).pathname;

/** A real request handler behind an in-process fetch, plus an API token. */
function setup() {
  const cfg = testConfig({ HOOKS_DIR: HOOKS });
  seedRunnerDist(cfg);
  const store = testStore();
  const exec = new FakeExec();
  const gfetch = new FakeFetch();
  const logs = new LogBus();
  const gh = new GitHub(gfetch.fn, "https://api");
  const tokens = new Tokens(store, new GitHubApp(store, gh, gfetch.fn));
  const orch = new Orchestrator({ cfg, store, docker: new Docker(exec), gh, logs, exec, fetch: gfetch.fn, alert: async () => {}, tokens });
  const watcher = new Watcher({ store, gh, orch, logs, alert: async () => {}, tokens });
  const handle = createHandler({ cfg, store, orch, watcher, gh, docker: new Docker(exec), logs, exec, fetch: gfetch.fn, tokens, app: new GitHubApp(store, gh, gfetch.fn), indexHtml: "", appJs: "", detected: null });
  const requests: Request[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const req = new Request(url, init);
    requests.push(req);
    return handle(req, { timeout: () => {} });
  }) as FetchFn;
  const { token } = store.createApiToken("ci");
  const out: string[] = [];
  const cli = (...argv: string[]) => runCli(argv, { fetch, env: { GHAAR_TOKEN: token, GHAAR_URL: "http://ghaar.test/" }, out: (l) => out.push(l) }, 1_000_000);
  return { store, orch, logs, exec, cli, out, requests, token, fetch };
}

describe("ghaar CLI (#48)", () => {
  test("status, jobs", async () => {
    const c = setup();
    expect(await c.cli("status")).toBe(0);
    expect(c.out[0]).toMatch(/^paused · 0 active · 0 standby \/ 4 · last poll never · webhooks off$/);
    expect(c.requests[0]!.url).toBe("http://ghaar.test/api/status");
    expect(c.requests[0]!.headers.get("authorization")).toBe(`Bearer ${c.token}`);
    // runners, queue wait, maintenance and errors are shown when present
    const st = c.orch.status();
    c.orch.status = () => ({ ...st, draining: true, lastError: "boom", runners: [{ name: "ghaar-a", kind: "active", node: "local", profile: "universal", target: "o/r", jobName: "build", startedAt: 0, assignedAt: 0, ready: true, fromCache: false }, { name: "ghaar-b", kind: "standby", node: "local", profile: "gpu", target: null, jobName: null, startedAt: 0, assignedAt: null, ready: true, fromCache: false }] });
    c.out.length = 0;
    await c.cli("status");
    expect(c.out).toEqual(["DRAINING · 0 active · 0 standby / 4 · last poll never · webhooks off", "  ghaar-a  active   universal  o/r › build", "  ghaar-b  standby  gpu", "error: boom"]);
    c.store.addJob({ target: "o/r", jobName: "test", profile: "universal", runner: "r", startedAt: 0, finishedAt: Date.UTC(2026, 11, 20, 9, 30), durationSec: 42, status: "failed", exitCode: 1, log: "" });
    c.out.length = 0;
    expect(await c.cli("jobs", "5")).toBe(0);
    expect(c.out).toEqual(["2026-12-20T09:30  failed        42s  o/r › test"]);
    expect(c.requests.at(-1)!.url).toBe("http://ghaar.test/api/jobs?limit=5");
    expect(await c.cli("jobs", "0")).toBe(1);
    expect(c.out.at(-1)).toBe("ghaar: jobs: N must be 1-100");
  });

  test("status extras: queue wait, maintenance, watcher error", async () => {
    const c = setup();
    const out: string[] = [];
    const fetch = (async () =>
      Response.json({
        draining: false, lastError: null, capacity: { active: 1, standby: 0, max: 2 }, runners: [],
        watcher: { running: true, lastPollAt: 999_000, lastError: "rate limited", webhook: { healthy: true } },
        queueWait: { p50: 2.4, p95: 30.6, n: 7 },
        maintenance: { phase: "active", start: 0, end: 3_600_000 },
      })) as unknown as FetchFn;
    await runCli(["status"], { fetch, env: { GHAAR_TOKEN: c.token }, out: (l) => out.push(l) }, 1_000_000);
    expect(out).toEqual([
      "polling · 1 active · 0 standby / 2 · last poll 1s ago · webhooks ok",
      "queue wait (24h, 7 jobs): p50 2s · p95 31s",
      "maintenance active: 1970-01-01T00:00:00.000Z → 1970-01-01T01:00:00.000Z",
      "watcher: rate limited",
    ]);
  });

  test("logs: recent lines, per runner, and -f follows", async () => {
    const c = setup();
    c.logs.publish("ghaar-a", "hello");
    c.logs.publish("ghaar-b", "other");
    expect(await c.cli("logs")).toBe(0);
    expect(c.out.map((l) => l.slice(9))).toEqual(["ghaar-a hello", "ghaar-b other"]);
    expect(c.requests.at(-1)!.url).toBe("http://ghaar.test/api/logs/stream?once=1");
    c.out.length = 0;
    await c.cli("logs", "ghaar-b");
    expect(c.out.map((l) => l.slice(9))).toEqual(["ghaar-b other"]);
    // -f follows the live stream (split across chunks, with keep-alives) until the server ends it
    const enc = new TextEncoder();
    let push!: (s: string) => void;
    let close!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        push = (x) => ctrl.enqueue(enc.encode(x));
        close = () => ctrl.close();
      },
    });
    const urls: string[] = [];
    const live = (async (url: string) => (urls.push(url), new Response(body))) as unknown as FetchFn;
    const out: string[] = [];
    const following = runCli(["logs", "-f", "ghaar-a"], { fetch: live, env: { GHAAR_TOKEN: "t" }, out: (l) => out.push(l) });
    push(": connected\n\n");
    push(`data: ${JSON.stringify({ ts: 0, runner: "ghaar-a", line: "one" })}\n\n: ping\n\ndata: {"ts":0,"runner":"ghaar-a",`);
    await Bun.sleep(5);
    expect(out).toEqual(["00:00:00 ghaar-a one"]);
    push(`"line":"two"}\n\n`);
    close();
    expect(await following).toBe(0);
    expect(out).toEqual(["00:00:00 ghaar-a one", "00:00:00 ghaar-a two"]);
    expect(urls).toEqual(["http://127.0.0.1:8080/api/logs/stream?runner=ghaar-a"]);
  });

  test("actions and doctor", async () => {
    const c = setup();
    for (const cmd of ["drain", "resume", "kill-all", "prepull"]) expect(await c.cli(cmd)).toBe(0);
    expect(c.out).toEqual(["draining: no new jobs; idle standbys removed", "resumed", "all runners killed", "pulling profile images (see `ghaar logs -f`)"]);
    expect(c.requests.filter((r) => r.method === "POST").map((r) => new URL(r.url).pathname)).toEqual(["/api/actions/drain", "/api/actions/resume", "/api/actions/kill-all", "/api/actions/prepull"]);
    // audited as the token
    expect(c.store.listAudit()[0]).toMatchObject({ actor: "token:ci", action: "POST /api/actions/prepull" });
    c.out.length = 0;
    const doctor = (checks: unknown) => runCli(["doctor"], { fetch: (async () => Response.json(checks)) as unknown as FetchFn, env: { GHAAR_TOKEN: "t" }, out: (l) => c.out.push(l) });
    expect(await doctor([{ name: "docker", status: "ok", detail: "27.0" }, { name: "disk", status: "warn", detail: "low" }, { name: "x", status: "?", detail: "" }])).toBe(0);
    expect(c.out).toEqual(["✔ docker: 27.0", "! disk: low", "? x: "]);
    expect(await doctor([{ name: "socket", status: "fail", detail: "missing" }])).toBe(1);
    expect(c.out.at(-1)).toBe("✖ socket: missing");
  });

  test("usage, flags, and errors", async () => {
    const c = setup();
    const out: string[] = [];
    const run = (argv: string[], env: Record<string, string> = {}, fetch: FetchFn = c.fetch) => runCli(argv, { fetch, env, out: (l) => out.push(l) });
    expect(await run([])).toBe(2);
    expect(out.pop()).toStartWith("usage: ghaar");
    expect(await run(["help"])).toBe(0);
    expect(await run(["status"])).toBe(1);
    expect(out.pop()).toContain("no API token");
    expect(await run(["status", "--token"])).toBe(1);
    expect(out.pop()).toBe("ghaar: --token needs a value");
    // flags win over env; trailing slashes are trimmed
    expect(await run(["--url", "http://x.test//", "--token", c.token, "status"], { GHAAR_TOKEN: "nope", GHAAR_URL: "http://y" })).toBe(0);
    expect(c.requests.at(-1)!.url).toBe("http://x.test/api/status");
    expect(await run(["status"], { GHAAR_TOKEN: "ghaar_wrong" })).toBe(1);
    expect(out.pop()).toBe("ghaar: unauthorized: the API token is wrong or was revoked");
    expect(await run(["frobnicate"], { GHAAR_TOKEN: c.token })).toBe(1);
    expect(out.pop()).toStartWith('ghaar: unknown command "frobnicate"');
    // API errors and unreachable servers become messages, not stack traces
    const errFetch = (async () => Response.json({ error: "global runner limit reached" }, { status: 409 })) as unknown as FetchFn;
    expect(await run(["drain"], { GHAAR_TOKEN: "t" }, errFetch)).toBe(1);
    expect(out.pop()).toBe("ghaar: global runner limit reached");
    const htmlFetch = (async () => new Response("<html>", { status: 502 })) as unknown as FetchFn;
    expect(await run(["status"], { GHAAR_TOKEN: "t" }, htmlFetch)).toBe(1);
    expect(out.pop()).toBe("ghaar: HTTP 502");
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as FetchFn;
    expect(await run(["status"], { GHAAR_TOKEN: "t", GHAAR_URL: "http://down" }, down)).toBe(1);
    expect(out.pop()).toBe("ghaar: cannot reach http://down: ECONNREFUSED");
    // unexpected bugs still throw
    const broken = (async () => Response.json(null)) as unknown as FetchFn;
    expect(run(["status"], { GHAAR_TOKEN: "t" }, broken)).rejects.toThrow();
  });
});

describe("ghaar mcp (#85)", () => {
  test("bridges stdio JSON-RPC lines to /api/mcp; notifications get no output; unreachable server → JSON-RPC error", async () => {
    const out: string[] = [];
    const bodies: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      bodies.push(`${url} ${init.body}`);
      return String(init.body).includes('"id"') ? new Response('{"jsonrpc":"2.0","id":1,"result":{}}') : new Response(null, { status: 202 });
    }) as unknown as FetchFn;
    async function* lines() {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}';
      yield "";
      yield '{"jsonrpc":"2.0","method":"notifications/initialized"}';
    }
    expect(await runCli(["mcp"], { fetch, env: { GHAAR_TOKEN: "t", GHAAR_URL: "http://g" }, out: (l) => out.push(l), lines: lines() })).toBe(0);
    expect(bodies).toEqual(['http://g/api/mcp {"jsonrpc":"2.0","id":1,"method":"ping"}', 'http://g/api/mcp {"jsonrpc":"2.0","method":"notifications/initialized"}']);
    expect(out).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}']);
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as FetchFn;
    async function* one() {
      yield '{"jsonrpc":"2.0","id":2,"method":"ping"}';
    }
    const o2: string[] = [];
    await runCli(["mcp"], { fetch: down, env: { GHAAR_TOKEN: "t" }, out: (l) => o2.push(l), lines: one() });
    expect(JSON.parse(o2[0]!).error.message).toBe("cannot reach http://127.0.0.1:8080: ECONNREFUSED");
    expect(await runCli(["mcp"], { fetch, env: { GHAAR_TOKEN: "t" }, out: () => {} })).toBe(0); // no stdin given: nothing to do
  });
});

describe("API tokens (#48)", () => {
  test("created from a session, shown once, revocable; tokens can't manage tokens", async () => {
    const c = setup();
    const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
      c.fetch(`http://ghaar.test${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const bearer = { authorization: `Bearer ${c.token}` };
    expect((await call("GET", "/api/tokens", bearer)).status).toBe(403);
    await c.store.setPassword("password123");
    const login = await call("POST", "/api/auth/login", {}, { password: "password123" });
    const cookie = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
    const created = await call("POST", "/api/tokens", cookie, { name: "laptop" });
    expect(created.status).toBe(201);
    const t = (await created.json()) as { id: number; token: string; name: string };
    expect(t.token).toMatch(/^ghaar_[0-9a-f]{48}$/);
    const list = (await (await call("GET", "/api/tokens", cookie)).json()) as Record<string, unknown>[];
    expect(list.map((x) => x.name)).toEqual(["ci", "laptop"]);
    expect(JSON.stringify(list)).not.toContain(t.token);
    expect((await call("POST", "/api/tokens", cookie, { name: "bad/name" })).status).toBe(400);
    expect((await call("POST", "/api/tokens", cookie, {})).status).toBe(400);
    expect((await call("POST", "/api/tokens", cookie, { name: "laptop" })).status).toBe(400);
    expect((await call("GET", "/api/status", { authorization: `Bearer ${t.token}` })).status).toBe(200);
    expect(c.store.listApiTokens().find((x) => x.name === "laptop")!.lastUsedAt).not.toBeNull();
    expect((await call("DELETE", `/api/tokens/${t.id}`, cookie)).status).toBe(200);
    expect((await call("DELETE", `/api/tokens/${t.id}`, cookie)).status).toBe(404);
    expect((await call("GET", "/api/status", { authorization: `Bearer ${t.token}` })).status).toBe(401);
    expect((await call("GET", "/api/status", { authorization: "Bearer not-a-ghaar-token" })).status).toBe(401);
  });
});
