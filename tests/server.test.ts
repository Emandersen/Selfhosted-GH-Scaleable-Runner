import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hmacSha256Hex } from "../src/crypto.ts";
import { Docker } from "../src/docker.ts";
import { GitHub } from "../src/github.ts";
import { LogBus } from "../src/logs.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { createHandler, hostCapacity, parseCookies, parseProfileInput, parseSize, redact, websocketHandlers } from "../src/server.ts";
import { DebugSessions, Terminals, type SpawnPty, type TermSocket } from "../src/debug.ts";
import { CacheServer } from "../src/cache-server.ts";
import { Watcher } from "../src/watcher.ts";
import { FakeExec, FakeFetch, jsonRes, pat, seedRunnerDist, tempDir, testConfig, testStore, until } from "./helpers.ts";
import { GitHubApp, Tokens } from "../src/github-app.ts";
import { Notifier } from "../src/notify.ts";
import { requiredRole } from "../src/auth.ts";

const HOOKS = new URL("../hooks", import.meta.url).pathname;

function setup() {
  const cfg = testConfig({ HOOKS_DIR: HOOKS });
  seedRunnerDist(cfg);
  const store = testStore();
  const exec = new FakeExec();
  const fetch = new FakeFetch()
    .on("POST", /generate-jitconfig/, () => jsonRes({ encoded_jit_config: "J" }))
    .on("GET", /\/user$/, () => jsonRes({ login: "me" }))
    .on("GET", /actions\/runners\?per_page=1/, () => jsonRes({ runners: [] }));
  const logs = new LogBus();
  const docker = new Docker(exec);
  const gh = new GitHub(fetch.fn, "https://api");
  const app = new GitHubApp(store, gh, fetch.fn, Date.now, "https://api", "https://gh");
  const tokens = new Tokens(store, app);
  const orch = new Orchestrator({ cfg, store, docker, gh, logs, exec, fetch: fetch.fn, alert: async () => {}, tokens });
  const watcher = new Watcher({ store, gh, orch, logs, alert: async () => {}, tokens });
  const handle = createHandler({ cfg, store, orch, watcher, gh, docker, logs, exec, fetch: fetch.fn, tokens, app, indexHtml: "<html>ui</html>", appJs: "console.log(1)", detected: null });
  const timeouts: number[] = [];
  const server = { timeout: (_r: Request, s: number) => timeouts.push(s) };
  let cookie = "";
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      }),
      server,
    );
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0]!;
    return res;
  };
  const j = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await call(method, path, body, headers);
    return { status: r.status, body: await r.json() };
  };
  const login = async () => {
    await store.setPassword("password123");
    await j("POST", "/api/auth/login", { password: "password123" });
  };
  return { cfg, store, exec, fetch, logs, orch, watcher, handle, app, tokens, call, j, login, timeouts, server, getCookie: () => cookie, setCookie: (c: string) => (cookie = c) };
}

describe("helpers", () => {
  test("parseCookies", () => {
    expect(parseCookies(null)).toEqual({});
    expect(parseCookies("a=1; b=x%20y; junk; =z")).toEqual({ a: "1", b: "x y" });
  });
  test("parseProfileInput", () => {
    expect(parseProfileInput({ name: " p ", labels: "a, self-hosted-autoscale, ,b" })).toEqual({
      name: "p", image: "", entrypoint: "", extraFlags: "", labels: ["a", "b"], autoCommitCache: true, minStandby: 0, maxJobMinutes: 60, limits: {}, isolated: false, nodeLabels: [], debugMinutes: 0, sizeCaps: {}, egressAudit: false,
    });
    expect(parseProfileInput({ name: "p", labels: ["x"], autoCommitCache: false, minStandby: "2", maxJobMinutes: 5 })).toMatchObject({ labels: ["x"], autoCommitCache: false, minStandby: 2, maxJobMinutes: 5 });
    expect(() => parseProfileInput({})).toThrow("name is required");
    expect(() => parseProfileInput({ name: "p", maxJobMinutes: 0 })).toThrow("maxJobMinutes");
    expect(() => parseProfileInput({ name: "p", minStandby: 1.5 })).toThrow("minStandby");
  });

  test("size caps for label-sized jobs are positive whole numbers (#53)", () => {
    expect(parseProfileInput({ name: "p", maxCpu: "8", maxMemoryGb: "32" }).sizeCaps).toEqual({ cpus: 8, memoryGb: 32 });
    expect(parseProfileInput({ name: "p", sizeCaps: { cpus: 2 } }).sizeCaps).toEqual({ cpus: 2 });
    expect(parseProfileInput({ name: "p", maxCpu: "", maxMemoryGb: "" }).sizeCaps).toEqual({});
    for (const bad of [{ maxCpu: "-1" }, { maxCpu: "1.5" }, { maxMemoryGb: "abc" }, { maxMemoryGb: 0 }]) expect(() => parseProfileInput({ name: "p", ...bad })).toThrow("must be an integer");
  });

  test("required node labels are validated: no shell, flag or markup smuggling (#16)", () => {
    expect(parseProfileInput({ name: "p", nodeLabels: "gpu, mem-64g ,gpu" }).nodeLabels).toEqual(["gpu", "mem-64g"]);
    for (const bad of ["gpu;rm -rf /", "--privileged", "<img src=x>", "a b", "$(id)", "x".repeat(65)]) {
      expect(() => parseProfileInput({ name: "p", nodeLabels: [bad] })).toThrow("labels may only contain");
    }
  });

  test("resource limits: parsed from form fields or a limits object, validated against host capacity (#13)", () => {
    const host = { cpus: 8, memBytes: 16 * 1024 ** 3 };
    const p = (x: Record<string, unknown>) => parseProfileInput({ name: "p", ...x }, host).limits;
    expect(p({})).toEqual({});
    expect(p({ cpus: "1.5", memory: "8g", pidsLimit: "512", gpus: "all", shmSize: "1g" })).toEqual({ cpus: "1.5", memory: "8g", pidsLimit: 512, gpus: "all", shmSize: "1g" });
    expect(p({ limits: { cpus: "2", gpus: "device=0,1" } })).toEqual({ cpus: "2", gpus: "device=0,1" });
    expect(p({ cpus: " ", memory: "", gpus: "" })).toEqual({});
    expect(() => p({ cpus: "0" })).toThrow("cpus must be a positive number");
    expect(() => p({ cpus: "abc" })).toThrow("cpus must be a positive number");
    expect(() => p({ cpus: "16" })).toThrow("exceeds this host's 8 CPUs");
    expect(() => p({ memory: "lots" })).toThrow("memory must look like 512m or 8g");
    expect(() => p({ memory: "1m" })).toThrow("at least 6m");
    expect(() => p({ memory: "32g" })).toThrow("exceeds this host's 16.0 GB of memory");
    expect(() => p({ shmSize: "0" })).toThrow("shmSize must look like");
    expect(() => p({ pidsLimit: "0" })).toThrow("pidsLimit");
    expect(() => p({ gpus: "some" })).toThrow('gpus must be "all"');
    expect(parseSize("512m")).toBe(512 * 1024 ** 2);
    expect(parseSize("2048")).toBe(2048);
    expect(parseSize("1.5G")).toBe(1.5 * 1024 ** 3);
    expect(parseSize("x")).toBeNull();
    // default host capacity comes from the OS
    expect(hostCapacity().cpus).toBeGreaterThan(0);
    expect(parseProfileInput({ name: "p", cpus: "1" }).limits).toEqual({ cpus: "1" });
  });
});

describe("server", () => {
  test("static assets, healthz, 404", async () => {
    const c = setup();
    expect(await (await c.call("GET", "/")).text()).toBe("<html>ui</html>");
    expect((await c.call("GET", "/index.html")).headers.get("content-type")).toContain("text/html");
    const js = await c.call("GET", "/app.js");
    expect(js.headers.get("cache-control")).toBe("no-cache"); // upgrades must not leave the old UI cached
    expect((await c.call("GET", "/")).headers.get("cache-control")).toBe("no-cache");
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toBe("console.log(1)");
    expect((await c.j("GET", "/healthz")).body).toEqual({ ok: true });
    expect((await c.call("GET", "/nope")).status).toBe(404);
  });

  test("first-boot setup, login, logout, session cookie flags", async () => {
    const c = setup();
    expect((await c.j("GET", "/api/auth/state")).body).toEqual({ setupRequired: true, authenticated: false, user: null, githubLogin: false });
    expect((await c.j("GET", "/api/status")).status).toBe(401);
    expect((await c.j("POST", "/api/auth/setup", { password: "short" })).status).toBe(400);
    expect((await c.j("POST", "/api/auth/setup", "{bad json")).status).toBe(400);
    expect((await c.j("POST", "/api/auth/setup", {})).status).toBe(400);
    const res = await c.call("POST", "/api/auth/setup", { password: "longenough" });
    const sc = res.headers.get("set-cookie")!;
    expect(sc).toContain("HttpOnly");
    expect(sc).toContain("SameSite=Lax");
    expect(sc).not.toContain("Secure");
    expect((await c.j("GET", "/api/auth/state")).body).toEqual({ setupRequired: false, authenticated: true, user: { name: "admin", role: "admin" }, githubLogin: false });
    expect((await c.j("POST", "/api/auth/setup", { password: "longenough" })).status).toBe(409);
    expect((await c.j("POST", "/api/auth/logout", {})).body).toEqual({ ok: true });
    expect((await c.j("GET", "/api/status")).status).toBe(401);
    expect((await c.j("POST", "/api/auth/login", { password: "wrong" })).status).toBe(401);
    expect((await c.j("POST", "/api/auth/login", {})).status).toBe(401);
    const r2 = await c.call("POST", "/api/auth/login", { password: "longenough" }, { "x-forwarded-proto": "https" });
    expect(r2.headers.get("set-cookie")).toContain("Secure");
    expect((await c.j("GET", "/api/status")).status).toBe(200);
  });

  test("mutations require JSON content type (CSRF hardening)", async () => {
    const c = setup();
    await c.login();
    const r = await c.handle(new Request("http://localhost/api/actions/drain", { method: "POST", headers: { cookie: c.getCookie(), "content-type": "text/plain" }, body: "x" }), c.server);
    expect(r.status).toBe(415);
  });

  test("status + actions", async () => {
    const c = setup();
    await c.login();
    await c.orch.init();
    const s = (await c.j("GET", "/api/status")).body;
    expect(s.capacity).toMatchObject({ standby: 1, max: 4 });
    expect(s.watcher).toMatchObject({ running: false });
    expect(s.versions).toEqual({ ghaar: "0.1.0", runner: null, schema: expect.any(Number) });
    expect((await c.j("POST", "/api/actions/spawn", {})).body.ok).toBe(true);
    expect(c.orch.counts().standby).toBe(2);
    expect((await c.j("POST", "/api/actions/spawn", { profileId: 999 })).status).toBe(409);
    expect((await c.j("POST", "/api/actions/prepull", {})).body).toEqual({ pulling: true });
    expect((await c.j("POST", "/api/actions/drain", {})).body).toEqual({ ok: true });
    expect(c.orch.draining).toBe(true);
    expect((await c.j("POST", "/api/actions/resume", {})).body).toEqual({ ok: true });
    expect(c.orch.draining).toBe(false);
    await until(() => c.orch.counts().standby >= 1);
    c.orch.draining = true;
    expect((await c.j("POST", "/api/actions/kill-all", {})).body).toEqual({ ok: true });
    expect(c.orch.runners.size).toBe(0);
  });

  test("profiles CRUD", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/profiles")).body).toHaveLength(1);
    const created = await c.j("POST", "/api/profiles", { name: "php", labels: "php" });
    expect(created.status).toBe(201);
    expect(created.body.labels).toEqual(["php"]);
    expect((await c.j("POST", "/api/profiles", { name: "php" })).status).toBe(409);
    expect((await c.j("POST", "/api/profiles", { name: "" })).status).toBe(400);
    const id = created.body.id;
    c.orch.crashPaused.add(id);
    expect((await c.j("PUT", `/api/profiles/${id}`, { name: "php8" })).body.name).toBe("php8");
    expect(c.orch.crashPaused.has(id)).toBe(false); // saving the profile is the fix: lifts the crash-loop pause
    expect((await c.j("PUT", "/api/profiles/999", { name: "x" })).status).toBe(404);
    expect((await c.j("DELETE", "/api/profiles/1", {})).status).toBe(409);
    expect((await c.j("DELETE", `/api/profiles/${id}`, {})).body).toEqual({ ok: true });
    expect((await c.j("PATCH", `/api/profiles/${id}`, {})).status).toBe(404);
  });

  test("credentials + targets + test token; PATs never returned", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("POST", "/api/credentials", { name: "", token: "" })).status).toBe(400);
    const cred = await c.j("POST", "/api/credentials", { name: "shared", token: "ghp_SECRET1" });
    expect(cred.status).toBe(201);
    expect(JSON.stringify(cred.body)).not.toContain("ghp_");
    expect((await c.j("POST", "/api/targets", { kind: "bad", name: "x" })).status).toBe(400);
    expect((await c.j("POST", "/api/targets", { kind: "org", name: "bad/name" })).body.error).toBe("invalid org name");
    expect((await c.j("POST", "/api/targets", { kind: "repo", name: "nope" })).body.error).toBe("repo must be owner/repo");
    expect((await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", profileId: 99 })).body.error).toBe("unknown profile");
    expect((await c.j("POST", "/api/targets", { kind: "repo", name: "o/r" })).body.error).toContain("PAT");
    const t1 = await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.body.id, maxConcurrency: 99 });
    expect(t1.status).toBe(201);
    expect(t1.body.maxConcurrency).toBe(99); // not clamped to GLOBAL_MAX_RUNNERS (#73)
    const t2 = await c.j("POST", "/api/targets", { kind: "org", name: "acme", token: "ghp_SECRET2", minWarm: 1, enabled: false });
    expect(t2.body).toMatchObject({ kind: "org", enabled: false, minWarm: 1 });
    expect(c.store.listCredentials().map((x) => x.name)).toEqual(["acme", "shared"]);
    // re-entering a PAT for an existing credential name updates it
    const t2b = await c.j("PUT", `/api/targets/${t2.body.id}`, { kind: "org", name: "acme", token: "ghp_SECRET3", credentialName: "acme" });
    expect(t2b.body.credentialId).toBe(t2.body.credentialId);
    expect(pat(c.store, t2.body.credentialId)).toBe("ghp_SECRET3");
    expect((await c.j("PUT", "/api/targets/999", { kind: "org", name: "acme", credentialId: cred.body.id })).status).toBe(404);
    c.watcher.targetErrors.set(t1.body.id, "oops");
    const list = await c.j("GET", "/api/targets");
    expect(list.body.find((t: any) => t.id === t1.body.id)).toMatchObject({ error: "oops", active: 0 });
    expect(list.body.find((t: any) => t.id === t2.body.id).error).toBeNull();
    const all = JSON.stringify([list.body, (await c.j("GET", "/api/credentials")).body]);
    expect(all).not.toContain("ghp_");
    expect((await c.j("POST", "/api/targets/test-token", { kind: "repo", name: "o/r", credentialId: cred.body.id })).body.ok).toBe(true);
    expect((await c.j("POST", "/api/targets/test-token", { kind: "repo", name: "o/r", token: "x" })).body.ok).toBe(true);
    expect((await c.j("POST", "/api/targets/test-token", { kind: "repo" })).status).toBe(400);
    expect((await c.j("DELETE", `/api/credentials/${cred.body.id}`, {})).status).toBe(409);
    expect((await c.j("DELETE", `/api/targets/${t1.body.id}`, {})).body).toEqual({ ok: true });
    expect((await c.j("DELETE", `/api/credentials/${cred.body.id}`, {})).body).toEqual({ ok: true });
  });

  test("jobs", async () => {
    const c = setup();
    await c.login();
    const job = c.store.addJob({ target: "o/r", jobName: "b", profile: "universal", runner: "ghaar-1", startedAt: 1, finishedAt: 2, durationSec: 1, status: "failed", exitCode: 1, log: "Error x" });
    const list = await c.j("GET", "/api/jobs");
    expect(list.body).toHaveLength(1);
    expect(list.body[0].log).toBeUndefined();
    expect((await c.j("GET", "/api/jobs?limit=0")).status).toBe(400);
    expect((await c.j("GET", `/api/jobs/${job.id}`)).body.log).toBe("Error x");
    expect((await c.j("GET", "/api/jobs/999")).status).toBe(404);
  });

  test("settings + test alert", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/settings")).body.globalMaxRunners).toBe(4);
    expect((await c.j("POST", "/api/settings/test-alert", {})).status).toBe(400);
    expect((await c.j("PUT", "/api/settings", { globalMaxRunners: 0 })).status).toBe(400);
    expect((await c.j("PUT", "/api/settings", "nope")).status).toBe(400);
    const s = await c.j("PUT", "/api/settings", { globalMaxRunners: "6", ntfyUrl: "https://ntfy/t" });
    expect(s.body).toMatchObject({ globalMaxRunners: 6, ntfyUrl: "https://ntfy/t" });
    c.fetch.on("POST", /ntfy/, () => jsonRes({}));
    expect((await c.j("POST", "/api/settings/test-alert", {})).body).toEqual({ ok: true, errors: [], results: [{ channel: "ntfy", ok: true, error: null }] });
    c.fetch.on("POST", /ntfy/, () => jsonRes({}, 500));
    expect((await c.j("POST", "/api/settings/test-alert", {})).body).toEqual({ ok: false, errors: ["ntfy: HTTP 500"], results: [{ channel: "ntfy", ok: false, error: "HTTP 500" }] });
    // one channel at a time (#55): unconfigured is reported, unknown refused; the test alert says who sent it
    expect((await c.j("POST", "/api/settings/test-alert", { channel: "slack" })).body.results).toEqual([{ channel: "slack", ok: false, error: "not configured" }]);
    expect((await c.j("POST", "/api/settings/test-alert", { channel: "email" })).status).toBe(400);
    await c.j("PUT", "/api/settings", { slackWebhook: "https://hooks.slack/x" });
    expect((await c.j("PUT", "/api/settings", { slackWebhook: "javascript:alert(1)" })).status).toBe(400);
    c.fetch.on("POST", /slack/, () => jsonRes({}));
    expect((await c.j("POST", "/api/settings/test-alert", { channel: "slack" })).body.ok).toBe(true);
    const slack = JSON.parse(c.fetch.calls.filter((x) => x.url.includes("slack")).at(-1)!.init.body as string);
    expect(slack.blocks[2].fields[0].text).toBe("*sent by*\nadmin");
  });

  test("cache listing and clearing", async () => {
    const c = setup();
    await c.login();
    const img = JSON.stringify({ Repository: "ghaar-cache/universal", Tag: "latest", Size: "2GB", CreatedAt: "2024-01-01 00:00:00 +0000 UTC" });
    c.exec.on((x) => (x[1] === "image" && x[2] === "ls" ? { stdout: img } : x[0] === "du" ? (x[2]!.endsWith("pkg") ? { code: 1 } : { stdout: `1234\t${x[2]}` }) : undefined));
    const r = await c.j("GET", "/api/cache");
    expect(r.body.images[0]).toMatchObject({ ref: "ghaar-cache/universal:latest", size: "2GB", expiresAt: Date.parse("2024-01-01T00:00:00Z") + 7 * 86_400_000 });
    // which profile it serves and when a runner last used it (#87); no prewarmer in this handler
    expect(r.body.images[0]).toMatchObject({ profile: { id: 1, name: "universal", prewarmable: expect.any(Boolean) }, prewarm: null, lastUsedAt: null });
    c.exec.handlers.unshift((x) => (x[1] === "image" && x[2] === "ls" ? { stdout: JSON.stringify({ Repository: "ghaar-cache/other", Tag: "latest", Size: "1GB", CreatedAt: "2024-01-01 00:00:00 +0000 UTC" }) } : undefined));
    expect((await c.j("GET", "/api/cache")).body.images[0]).toMatchObject({ profile: null, prewarm: null });
    c.exec.handlers.shift();
    expect(r.body.disk).toEqual({ toolcache: 1234, pkg: 0 });
    expect((await c.j("POST", "/api/cache/clear", { image: "ubuntu:latest" })).status).toBe(400);
    await c.j("POST", "/api/cache/clear", { image: "ghaar-cache/x:latest" });
    expect(c.exec.calls).toContainEqual(["docker", "rmi", "-f", "ghaar-cache/x:latest"]);
    const f = join(c.cfg.dataDir, ".cache", "pkg", "npm", "blob");
    mkdirSync(join(c.cfg.dataDir, ".cache", "pkg", "npm"), { recursive: true });
    writeFileSync(f, "x");
    await c.j("POST", "/api/cache/clear", { disk: true });
    expect(existsSync(f)).toBe(false);
    expect(existsSync(join(c.cfg.dataDir, ".cache", "toolcache"))).toBe(true);
    await c.j("POST", "/api/cache/clear", { all: true });
    expect(c.exec.calls).toContainEqual(["docker", "rmi", "-f", "ghaar-cache/universal:latest"]);
    expect((await c.j("POST", "/api/cache/clear", {})).body).toEqual({ ok: true });
  });

  test("SSE log stream replays and streams, filters by runner", async () => {
    const c = setup();
    await c.login();
    c.logs.publish("ghaar-a", "old a");
    c.logs.publish("ghaar-b", "old b");
    const res = await c.call("GET", "/api/logs/stream?runner=ghaar-a");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(c.timeouts).toEqual([0]);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    const readUntil = async (s: string) => {
      while (!text.includes(s)) text += dec.decode((await reader.read()).value);
    };
    await readUntil("old a");
    c.logs.publish("ghaar-b", "new b");
    c.logs.publish("ghaar-a", "new a");
    await readUntil("new a");
    expect(text).toContain(": connected");
    expect(text).not.toContain("old b");
    expect(text).not.toContain("new b");
    await reader.cancel();
    c.logs.publish("ghaar-a", "after cancel"); // no throw after unsubscribe

    const all = await c.call("GET", "/api/logs/stream");
    const r2 = all.body!.getReader();
    let first = "";
    while (!first.includes("old b")) first += dec.decode((await r2.read()).value);
    expect(first).toContain("old b");
    await r2.cancel();
  });

  test("SSE keep-alive ping", async () => {
    const c = setup();
    await c.login();
    const realSetInterval = globalThis.setInterval;
    let pinger: (() => void) | null = null;
    (globalThis as any).setInterval = (fn: () => void) => {
      pinger = fn;
      return 1;
    };
    try {
      const res = await c.call("GET", "/api/logs/stream");
      const reader = res.body!.getReader();
      await reader.read();
      pinger!();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(": ping\n\n");
      await reader.cancel();
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });

  test("GitHub webhook with HMAC verification dispatches straight from the payload", async () => {
    const c = setup();
    const payload = (action: string, labels: string[]) => JSON.stringify({ action, workflow_job: { labels }, repository: { full_name: "acme/app" } });
    const send = (body: string, sig: string | null, event = "workflow_job") =>
      c.j("POST", "/api/webhooks/github", body, { "x-github-event": event, ...(sig ? { "x-hub-signature-256": sig } : {}) });
    const sign = (b: string) => `sha256=${hmacSha256Hex("whsec", b)}`;
    expect((await send(payload("queued", []), null)).status).toBe(404);
    c.store.updateSettings({ webhookSecret: "whsec" });
    expect((await send(payload("queued", []), "sha256=bad")).status).toBe(401);
    expect(c.watcher.status().webhook).toEqual({ lastAt: null, count: 0, healthy: false });
    expect((await send("{}", sign("{}"), "ping")).body).toEqual({ ok: true });
    expect(c.watcher.status().webhook).toMatchObject({ count: 1, healthy: true });
    expect((await send("{}", sign("{}"), "issues")).body).toEqual({ ignored: true });
    expect((await send(payload("completed", ["self-hosted-autoscale"]), sign(payload("completed", ["self-hosted-autoscale"])))).body).toEqual({ ignored: true });
    // label matching is per target (watcher): unmatched repo → nothing to dispatch
    expect((await send(payload("queued", ["ubuntu-latest"]), sign(payload("queued", ["ubuntu-latest"])))).body).toEqual({ dispatching: false });
    expect((await send(JSON.stringify({ action: "queued" }), sign(JSON.stringify({ action: "queued" })))).body).toEqual({ ignored: true });
    const offered: any[] = [];
    c.watcher.jobQueued = (job) => (offered.push(job), job.repo === "acme/app" ? Promise.resolve() : null);
    // raw text: a JS number literal would already be rounded before reaching JSON
    const good = '{"action":"queued","workflow_job":{"id":9007199254740993,"run_id":5,"name":"build","labels":["self-hosted-autoscale"],"head_branch":"main"},"repository":{"full_name":"acme/app"}}';
    expect((await send(good, sign(good))).body).toEqual({ dispatching: true });
    expect(offered).toEqual([{ id: "9007199254740993", runId: 5, name: "build", repo: "acme/app", labels: ["self-hosted-autoscale"], branch: "main" }]);
    const other = good.replace("acme/app", "else/x");
    expect((await send(other, sign(other))).body).toEqual({ dispatching: false });
    const noRepo = JSON.stringify({ action: "queued", workflow_job: { id: 1, run_id: 1, name: "x", labels: ["self-hosted-autoscale"] } });
    expect((await send(noRepo, sign(noRepo))).body).toEqual({ ignored: true });
    // completed jobs feed the flaky detector (#41)
    const done = (attempt: number, conclusion: string | null, extra = {}) => JSON.stringify({ action: "completed", workflow_job: { id: 1, run_id: 1, name: "test", labels: [], head_sha: "abcdef1234", workflow_name: "CI", run_attempt: attempt, conclusion, ...extra }, repository: { full_name: "acme/app" } });
    expect((await send(done(1, null), sign(done(1, null)))).body).toEqual({ ignored: true }); // in progress
    expect((await send(done(1, "failure"), sign(done(1, "failure")))).body).toEqual({ recorded: true, flaky: false });
    expect((await send(done(2, "success"), sign(done(2, "success")))).body).toEqual({ recorded: true, flaky: true });
    expect(c.logs.recent().at(-1)!.line).toContain("flaky: acme/app › CI › test failed and passed on abcdef1");
    const bare = done(3, "success", { workflow_name: undefined, run_attempt: undefined });
    expect((await send(bare, sign(bare))).body).toEqual({ recorded: true, flaky: false });
    await c.login();
    expect((await c.j("GET", "/api/flaky")).body).toMatchObject([{ repo: "acme/app", workflow: "CI", job: "test", commits: 1, lastSha: "abcdef1234" }]);
    // ...and step timings (#40)
    const steps = done(4, "success", { steps: [{ name: "npm ci", conclusion: "success", started_at: "2026-12-20T10:00:00Z", completed_at: "2026-12-20T10:00:30Z" }] });
    await send(steps, sign(steps));
    expect(c.store.listStepTimings(0)).toMatchObject([{ repo: "acme/app", workflow: "CI", job: "test", step: "npm ci", seconds: 30 }]);
    expect((await c.j("GET", "/api/slow-steps")).body).toEqual([]);
  });

  test("unexpected errors become 500", async () => {
    const c = setup();
    await c.login();
    c.orch.status = () => {
      throw new Error("kaput");
    };
    expect(await c.j("GET", "/api/status")).toEqual({ status: 500, body: { error: "kaput" } });
  });
});

describe("GitHub App routes", () => {
  const PEM = (() => {
    const { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
    return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  })();

  test("status before connecting suggests the base URL (honours proxy headers)", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/github-app")).body).toEqual({ suggestedBaseUrl: "http://localhost", configured: false });
    const r = await c.j("GET", "/api/github-app", undefined, { "x-forwarded-proto": "https", "x-forwarded-host": "ghr.example.com" });
    expect(r.body.suggestedBaseUrl).toBe("https://ghr.example.com");
  });

  test("manifest → callback (state checked) → install redirect → setup sync → status/sync/disconnect", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("POST", "/api/github-app/manifest", { baseUrl: "nope" })).status).toBe(400);
    expect((await c.j("POST", "/api/github-app/manifest", { baseUrl: "http://x", owner: "bad org!" })).status).toBe(400);
    expect((await c.j("POST", "/api/github-app/manifest", {})).status).toBe(400);
    const m = await c.j("POST", "/api/github-app/manifest", { baseUrl: "http://192.168.1.5:8080/x", owner: "acme", webhooks: true });
    expect(m.body.action).toStartWith("https://gh/organizations/acme/settings/apps/new?state=");
    const manifest = JSON.parse(m.body.manifest);
    expect(manifest.redirect_url).toBe("http://192.168.1.5:8080/api/github-app/callback");
    expect(manifest.hook_attributes.url).toBe("http://192.168.1.5:8080/api/webhooks/github");
    const state = new URL(m.body.action).searchParams.get("state")!;

    expect((await c.j("GET", "/api/github-app/callback?code=c&state=wrong")).status).toBe(400);
    c.fetch.on("POST", /app-manifests\/c1\/conversions/, () =>
      jsonRes({ id: 1, slug: "ghaar-x", client_id: "Iv1", pem: PEM, html_url: "https://gh/apps/ghaar-x", webhook_secret: "whsec", owner: { login: "me", type: "User" } }, 201),
    );
    const cb = await c.call("GET", `/api/github-app/callback?code=c1&state=${state}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("https://gh/apps/ghaar-x/installations/new");
    expect(c.store.getGitHubApp()!.webhookSecret).toBe("whsec"); // stored on the app, not the global setting (#75)
    expect(c.store.getSettings().webhookSecret).toBe("");
    expect(c.logs.recent().some((l) => l.line.includes("GitHub App ghaar-x created"))).toBe(true);
    // state is single-use
    expect((await c.j("GET", `/api/github-app/callback?code=c1&state=${state}`)).status).toBe(400);

    c.store.updateSettings({ autoAddNewRepos: true });
    let installs: unknown = [{ id: 3, account: { login: "acme", type: "Organization" }, repository_selection: "all" }];
    c.fetch.on("GET", /\/app$/, () => jsonRes({ events: ["workflow_job"] }));
    c.fetch.on("GET", /\/app\/hook\/config$/, () => jsonRes({ url: "http://192.168.1.5:8080/api/webhooks/github" }));
    c.fetch.on("GET", /\/app\/hook\/deliveries/, () => jsonRes([]));
    c.fetch.on("GET", /\/app\/installations/, () => (installs === "fail" ? jsonRes({ message: "nope" }, 500) : jsonRes(installs)));
    const setupRes = await c.call("GET", "/api/github-app/setup?installation_id=3&setup_action=install");
    expect(setupRes.headers.get("location")).toBe("/#targets:synced:1");
    expect(c.store.listTargets().map((t) => t.name)).toEqual(["acme"]);

    const st = await c.j("GET", "/api/github-app");
    expect(st.body).toMatchObject({ configured: true, slug: "ghaar-x", installUrl: "https://gh/apps/ghaar-x/installations/new", error: null });
    expect(st.body.installations).toEqual([{ id: 3, account: "acme", type: "Organization", selection: "all" }]);
    expect(JSON.stringify(st.body)).not.toContain("PRIVATE KEY");

    expect((await c.j("POST", "/api/github-app/sync", {})).body.added).toEqual([]);
    installs = "fail";
    expect((await c.j("GET", "/api/github-app")).body.error).toContain("500");
    expect((await c.j("POST", "/api/github-app/sync", {})).status).toBe(400);
    expect((await c.call("GET", "/api/github-app/setup")).headers.get("location")).toStartWith("/#targets:error:GitHub%20500");

    expect((await c.j("DELETE", "/api/github-app", {})).body).toEqual({ ok: true });
    expect((await c.j("GET", "/api/github-app")).body.configured).toBe(false);
  });

  test("expired state is rejected; app-backed targets save and test-token without a PAT", async () => {
    const c = setup();
    await c.login();
    const m = await c.j("POST", "/api/github-app/manifest", { baseUrl: "http://localhost:8080" });
    const state = new URL(m.body.action).searchParams.get("state")!;
    expect(m.body.action).toStartWith("https://gh/settings/apps/new?");
    c.store.setRaw("githubAppState", `${state}:1`);
    expect((await c.j("GET", `/api/github-app/callback?code=x&state=${state}`)).status).toBe(400);
    c.store.db.query("DELETE FROM settings WHERE key = 'githubAppState'").run();
    expect((await c.j("GET", "/api/github-app/callback?code=x&state=")).status).toBe(400);

    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "c", pem: PEM, htmlUrl: "https://gh/apps/s" });
    const cred = c.store.upsertAppCredential("GitHub App · acme", 3);
    c.fetch.on("POST", /installations\/3\/access_tokens/, () => jsonRes({ token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    c.fetch.on("GET", /\/orgs\/acme\/actions\/runners/, () => jsonRes({ runners: [] }));
    const t = await c.j("POST", "/api/targets", { kind: "org", name: "acme", credentialId: cred });
    expect(t.status).toBe(201);
    const tt = await c.j("POST", "/api/targets/test-token", { kind: "org", name: "acme", credentialId: cred });
    expect(tt.body).toEqual({ ok: true, message: "OK: the GitHub App can manage runners on acme" });
    // minting failure → treated as "no token"
    const bad = c.store.upsertAppCredential("GitHub App · gone", 4);
    c.fetch.on("POST", /installations\/4\/access_tokens/, () => jsonRes({}, 404));
    expect((await c.j("POST", "/api/targets/test-token", { kind: "org", name: "gone", credentialId: bad })).status).toBe(400);
  });
});

describe("GitHub App webhooks", () => {
  const PEM = (() => {
    const { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
    return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  })();
  const sign = (b: string) => `sha256=${hmacSha256Hex("whsec", b)}`;

  test("installation events re-sync targets immediately; sync failures are logged", async () => {
    const c = setup();
    c.store.updateSettings({ autoAddNewRepos: true });
    c.store.updateSettings({ webhookSecret: "whsec" });
    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "c", pem: PEM, htmlUrl: "https://gh/apps/s" });
    c.fetch.on("GET", /\/app\/installations/, () => jsonRes([{ id: 3, account: { login: "acme", type: "Organization" }, repository_selection: "all" }]));
    for (const event of ["installation", "installation_repositories"]) {
      const r = await c.j("POST", "/api/webhooks/github", "{}", { "x-github-event": event, "x-hub-signature-256": sign("{}") });
      expect(r.body).toEqual({ syncing: true });
    }
    await until(() => c.store.listTargets().length === 1);
    c.store.clearGitHubApp();
    await c.j("POST", "/api/webhooks/github", "{}", { "x-github-event": "installation", "x-hub-signature-256": sign("{}") });
    await until(() => c.logs.recent().some((l) => l.line.includes("GitHub App sync after installation failed: no GitHub App is connected")));
  });

  test("several GitHub Apps (#75): each app's own webhook secret verifies; status lists every app; ?app= picks one", async () => {
    const c = setup();
    await c.login();
    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "c", pem: PEM, htmlUrl: "https://gh/apps/s", webhookSecret: "first" });
    c.store.setGitHubApp({ id: 2, slug: "org-app", clientId: "c2", pem: PEM, htmlUrl: "https://gh/apps/org-app", owner: { login: "acme", type: "Organization" }, webhookSecret: "second" });
    const signWith = (secret: string) => `sha256=${hmacSha256Hex(secret, "{}")}`;
    expect((await c.j("POST", "/api/webhooks/github", "{}", { "x-github-event": "ping", "x-hub-signature-256": signWith("second") })).status).toBe(200);
    expect((await c.j("POST", "/api/webhooks/github", "{}", { "x-github-event": "ping", "x-hub-signature-256": signWith("first") })).status).toBe(200);
    expect((await c.j("POST", "/api/webhooks/github", "{}", { "x-github-event": "ping", "x-hub-signature-256": signWith("nope") })).status).toBe(401);
    // one app answers, the other errors: both listed, installations merged
    let calls = 0;
    c.fetch.on("GET", /\/app\/installations/, () => (++calls === 1 ? jsonRes([{ id: 3, account: { login: "me", type: "User" }, repository_selection: "all" }]) : jsonRes({ message: "Bad credentials" }, 401)));
    const st = (await c.j("GET", "/api/github-app")).body;
    expect(st.apps.map((a: { slug: string; owner: string | null; error: string | null }) => [a.slug, a.owner, !!a.error])).toEqual([["s", null, false], ["org-app", "acme", true]]);
    expect(st.installations).toHaveLength(1);
    expect(st.apps[1].installUrl).toBe("https://gh/apps/org-app/installations/new");
    // ?app= targets one app; unknown ids are "not connected"; DELETE ?app= removes just that one
    expect((await c.j("POST", "/api/github-app/webhook/test?app=99", {})).status).toBe(400);
    expect((await c.j("DELETE", "/api/github-app?app=2", {})).body).toEqual({ ok: true });
    expect(c.store.getGitHubApps().map((a) => a.id)).toEqual([1]);
  });

  test("status shows hook health; public URL and test endpoints", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("POST", "/api/github-app/webhook", { publicUrl: "https://x" })).status).toBe(400);
    expect((await c.j("POST", "/api/github-app/webhook/test", {})).status).toBe(400);
    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "c", pem: PEM, htmlUrl: "https://gh/apps/s", owner: { login: "acme", type: "Organization" } });
    let hookUrl = "http://localhost:8080/api/webhooks/github";
    let deliveries: unknown[] = [];
    c.fetch.on("GET", /\/app\/installations/, () => jsonRes([]));
    c.fetch.on("GET", /\/app$/, () => jsonRes({ events: [] }));
    c.fetch.on("GET", /\/app\/hook\/config$/, () => jsonRes({ url: hookUrl }));
    c.fetch.on("GET", /\/app\/hook\/deliveries/, () => jsonRes(deliveries));
    const patches: any[] = [];
    c.fetch.on("PATCH", /\/app\/hook\/config$/, (_u, init) => {
      hookUrl = JSON.parse(String(init.body)).url;
      patches.push(JSON.parse(String(init.body)));
      return jsonRes({ url: hookUrl });
    });
    const redelivered: string[] = [];
    c.fetch.on("POST", /\/app\/hook\/deliveries\/\d+\/attempts$/, (u) => (redelivered.push(u), jsonRes({}, 202)));

    const st = (await c.j("GET", "/api/github-app")).body;
    expect(st.settingsUrl).toBe("https://gh/organizations/acme/settings/apps/s/permissions");
    expect(st.webhook).toEqual({ enabled: true, url: hookUrl, subscribed: false, deliveries: [], lastAt: null, count: 0, healthy: false, pollSeconds: 3 });

    expect((await c.j("POST", "/api/github-app/webhook", { publicUrl: "nope" })).status).toBe(400);
    expect(c.store.getSettings().webhookSecret).toBe("");
    expect((await c.j("POST", "/api/github-app/webhook", { publicUrl: "https://ghaar.example.com/ignored/path" })).body).toEqual({
      url: "https://ghaar.example.com/api/webhooks/github",
      secretCreated: true,
    });
    // a secret is minted, stored, and sent to GitHub in the same call; later saves keep it
    const secret = c.store.getGitHubApp()!.webhookSecret;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(patches[0]).toEqual({ url: "https://ghaar.example.com/api/webhooks/github", content_type: "json", insecure_ssl: "0", secret });
    expect((await c.j("POST", "/api/github-app/webhook", { publicUrl: "https://b.example.com" })).body.secretCreated).toBe(false);
    expect(patches[1].secret).toBeUndefined();
    expect(c.store.getGitHubApp()!.webhookSecret).toBe(secret);
    expect((await c.j("POST", "/api/github-app/webhook/test", {})).body.error).toContain("no deliveries to resend yet");
    deliveries = [{ id: 77, event: "workflow_job", action: "queued", status_code: 502, delivered_at: "2026-01-01T00:00:00Z", redelivery: false }];
    expect((await c.j("POST", "/api/github-app/webhook/test", {})).body).toEqual({ ok: true });
    expect(redelivered).toEqual(["https://api/app/hook/deliveries/77/attempts"]);
    const st2 = (await c.j("GET", "/api/github-app")).body;
    expect(st2.webhook.deliveries).toEqual([{ id: 77, event: "workflow_job.queued", status: 502, at: Date.parse("2026-01-01T00:00:00Z") }]);
    c.fetch.on("PATCH", /\/app\/hook\/config$/, () => jsonRes({ message: "nope" }, 422));
    expect((await c.j("POST", "/api/github-app/webhook", { publicUrl: "https://y" })).status).toBe(502);
  });
});

describe("GitHub App without a webhook (created before webhooks were default)", () => {
  const PEM = (() => {
    const { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
    return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  })();

  test("hook endpoints answering 404 show as 'not enabled' and never hide installations; other hook errors are isolated", async () => {
    const c = setup();
    await c.login();
    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "c", pem: PEM, htmlUrl: "https://gh/apps/s" });
    c.fetch.on("GET", /\/app\/installations/, () => jsonRes([{ id: 3, account: { login: "me", type: "User" }, repository_selection: "selected" }]));
    c.fetch.on("GET", /\/app$/, () => jsonRes({ events: [] }));
    c.fetch.on("GET", /\/app\/hook\/config$/, () => jsonRes({ message: "Not Found" }, 404));
    c.fetch.on("GET", /\/app\/hook\/deliveries/, () => jsonRes({ message: "Not Found" }, 404));
    const st = (await c.j("GET", "/api/github-app")).body;
    expect(st.error).toBeNull();
    expect(st.installations).toHaveLength(1);
    expect(st.webhook).toMatchObject({ enabled: false, url: "", deliveries: [], subscribed: false });

    c.fetch.on("GET", /\/app\/hook\/deliveries/, () => jsonRes({ message: "boom" }, 500));
    const st2 = (await c.j("GET", "/api/github-app")).body;
    expect(st2.installations).toHaveLength(1);
    expect(st2.webhook.error).toContain("GitHub 500");
  });
});

describe("fork policy on targets (#12)", () => {
  test("validated on create/update; defaults to block; profile policy needs an existing profile", async () => {
    const c = setup();
    await c.login();
    const cred = (await c.j("POST", "/api/credentials", { name: "c", token: "ghp_x" })).body;
    const base = { kind: "repo", name: "o/r", credentialId: cred.id };
    const t = await c.j("POST", "/api/targets", base);
    expect(t.body).toMatchObject({ forkPolicy: "block", forkProfileId: null });
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { ...base, forkPolicy: "yolo" })).body.error).toContain("forkPolicy must be");
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { ...base, forkPolicy: "profile" })).body.error).toContain("forkProfileId");
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { ...base, forkPolicy: "profile", forkProfileId: 99 })).body.error).toBe("unknown fork profile");
    const iso = (await c.j("POST", "/api/profiles", { name: "iso", isolated: true })).body;
    expect(iso.isolated).toBe(true);
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { ...base, forkPolicy: "profile", forkProfileId: iso.id })).body).toMatchObject({ forkPolicy: "profile", forkProfileId: iso.id });
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { ...base, forkPolicy: "allow", forkProfileId: iso.id })).body).toMatchObject({ forkPolicy: "allow", forkProfileId: null });
  });
});

describe("label aliases on targets (#7)", () => {
  test("parsed from a comma list or array, deduped, validated; acceptUnlabelled defaults off", async () => {
    const c = setup();
    await c.login();
    const cred = (await c.j("POST", "/api/credentials", { name: "c", token: "ghp_x" })).body;
    const t = await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.id, labelAliases: "gpu, ubuntu-latest, gpu" });
    expect(t.body).toMatchObject({ labelAliases: ["gpu", "ubuntu-latest"], acceptUnlabelled: false });
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { kind: "repo", name: "o/r", credentialId: cred.id, labelAliases: ["x"], acceptUnlabelled: true })).body).toMatchObject({ labelAliases: ["x"], acceptUnlabelled: true });
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { kind: "repo", name: "o/r", credentialId: cred.id, labelAliases: "bad label" })).status).toBe(400);
  });
});

describe("priority branches on targets (#19)", () => {
  test("default to main/master/release/*, parsed from a list, validated", async () => {
    const c = setup();
    await c.login();
    const cred = (await c.j("POST", "/api/credentials", { name: "c", token: "ghp_x" })).body;
    const t = await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.id });
    expect(t.body.priorityBranches).toEqual(["main", "master", "release/*"]);
    const put = (priorityBranches: unknown) => c.j("PUT", `/api/targets/${t.body.id}`, { kind: "repo", name: "o/r", credentialId: cred.id, priorityBranches });
    expect((await put("main, hotfix/*")).body.priorityBranches).toEqual(["main", "hotfix/*"]);
    expect((await put("")).body.priorityBranches).toEqual([]);
    expect((await put("bad branch")).status).toBe(400);
  });
});

describe("target quotas (#36)", () => {
  test("dailyMinutes validated; targets list reports today's usage", async () => {
    const c = setup();
    await c.login();
    const cred = (await c.j("POST", "/api/credentials", { name: "c", token: "ghp_x" })).body;
    const t = await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.id, dailyMinutes: 120 });
    expect(t.body.dailyMinutes).toBe(120);
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { kind: "repo", name: "o/r", credentialId: cred.id, dailyMinutes: -1 })).status).toBe(400);
    c.store.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 0, finishedAt: Date.now(), durationSec: 150, status: "succeeded", exitCode: 0, log: "" });
    expect((await c.j("GET", "/api/targets")).body[0]).toMatchObject({ dailyMinutes: 120, usedMinutesToday: 3 });
  });
});

describe("repo picker routes (#4)", () => {
  test("available/select validate input; setup redirect opens the picker unless auto-add is on", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/github-app/available")).status).toBe(400);
    c.app.available = async () => [];
    let got: unknown[] = [];
    c.app.select = async (picks, profileId) => ((got = [picks, profileId]), ["o/r"]);
    c.app.sync = async () => ({ installations: [], added: [], disabled: [], reenabled: [] });
    expect((await c.j("GET", "/api/github-app/available")).body).toEqual([]);
    expect((await c.j("POST", "/api/github-app/select", { picks: [{ kind: "repo", name: "o/r" }] })).body).toEqual({ added: ["o/r"] });
    expect(got).toEqual([[{ kind: "repo", name: "o/r" }], 1]);
    await c.j("POST", "/api/github-app/select", {});
    expect(got).toEqual([[], 1]);
    expect((await c.j("POST", "/api/github-app/select", { picks: [], profileId: 99 })).body.error).toBe("unknown profile");
    c.app.select = async () => {
      throw new Error("nope is not accessible to the GitHub App");
    };
    expect((await c.j("POST", "/api/github-app/select", { picks: [] })).body.error).toContain("not accessible");
    expect((await c.call("GET", "/api/github-app/setup")).headers.get("location")).toBe("/#targets:pick");
    c.store.updateSettings({ autoAddNewRepos: true });
    expect((await c.call("GET", "/api/github-app/setup")).headers.get("location")).toBe("/#targets:synced:0");
    expect((await c.j("PUT", "/api/settings", { autoAddNewRepos: false })).body.autoAddNewRepos).toBe(false);
  });
});

describe("verify setup (#5)", () => {
  test("workflow uses the target's labels; state goes waiting → assigned → running → succeeded/failed since the given time", async () => {
    const c = setup();
    await c.login();
    const cred = (await c.j("POST", "/api/credentials", { name: "c", token: "ghp_x" })).body;
    const gpu = (await c.j("POST", "/api/profiles", { name: "gpu", labels: "gpu" })).body;
    const t = (await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.id, profileId: gpu.id, labelAliases: "big" })).body;
    expect((await c.j("GET", "/api/targets/999/verify")).status).toBe(404);
    const v = async (since = 0) => (await c.j("GET", `/api/targets/${t.id}/verify?since=${since}`)).body;
    const first = await v();
    expect(first.yaml).toContain("runs-on: [self-hosted-autoscale, gpu, big]");
    expect(first.yaml).toContain("workflow_dispatch");
    expect(first).toMatchObject({ state: "waiting", runner: null, job: null });
    const runners: any[] = [{ name: "ghaar-1", kind: "active", target: "o/r", jobName: null }];
    c.orch.status = () => ({ runners }) as any;
    expect(await v()).toMatchObject({ state: "assigned", runner: "ghaar-1" });
    runners[0].jobName = "check";
    expect((await v()).state).toBe("running");
    runners.length = 0;
    const job = c.store.addJob({ target: "o/r", jobName: "check", profile: "gpu", runner: "ghaar-1", startedAt: 1000, finishedAt: 2000, durationSec: 1, status: "succeeded", exitCode: 0, log: "" });
    expect(await v(1500)).toMatchObject({ state: "succeeded", job: { id: job.id, status: "succeeded", jobName: "check" } });
    expect((await v(2500)).state).toBe("waiting"); // finished before the verify started
    c.store.addJob({ target: "o/r", jobName: "check", profile: "gpu", runner: "ghaar-2", startedAt: 3000, finishedAt: 4000, durationSec: 1, status: "failed", exitCode: 1, log: "" });
    expect((await v(2500)).state).toBe("failed");
    c.store.deleteTarget(t.id);
    const orphan = c.store.createTarget({ kind: "repo", name: "x/y", profileId: 999, credentialId: null, maxConcurrency: 1, minWarm: 0, enabled: true });
    expect((await c.j("GET", `/api/targets/${orphan.id}/verify`)).body.yaml).toContain("runs-on: [self-hosted-autoscale]");
  });
});

describe("setup wizard state (#1)", () => {
  test("github → targets → verified progress; dismiss persists", async () => {
    const c = setup();
    await c.login();
    const s = async () => (await c.j("GET", "/api/setup")).body;
    expect(await s()).toEqual({ github: false, targets: 0, verified: false, dismissed: false });
    const cred = (await c.j("POST", "/api/credentials", { name: "c", token: "ghp_x" })).body;
    expect((await s()).github).toBe(true);
    await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.id });
    expect((await s()).targets).toBe(1);
    c.store.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 1, finishedAt: 2, durationSec: 1, status: "failed", exitCode: 1, log: "" });
    expect((await s()).verified).toBe(false);
    c.store.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 1, finishedAt: 2, durationSec: 1, status: "succeeded", exitCode: 0, log: "" });
    expect((await s()).verified).toBe(true);
    expect((await c.j("POST", "/api/setup/dismiss", {})).body).toEqual({ ok: true });
    expect((await s()).dismissed).toBe(true);
    // a connected GitHub App alone also counts as "github"
    const c2 = setup();
    await c2.login();
    c2.store.setGitHubApp({ id: 1, slug: "s", clientId: "c", pem: "x", htmlUrl: "h" });
    expect((await c2.j("GET", "/api/setup")).body.github).toBe(true);
  });
});

describe("doctor route (#3)", () => {
  test("GET /api/doctor returns the checks (auth required)", async () => {
    const c = setup();
    expect((await c.j("GET", "/api/doctor")).status).toBe(401);
    await c.login();
    c.fetch.on("GET", /zen/, () => new Response("ok", { headers: { date: new Date().toUTCString() } }));
    c.exec.on((x) => (x[1] === "version" ? { stdout: "27\n" } : x[1] === "info" ? { stdout: "{}" } : undefined));
    const checks = (await c.j("GET", "/api/doctor")).body as { name: string; status: string }[];
    expect(checks.map((x) => x.name)).toContain("docker daemon");
    expect(checks.find((x) => x.name === "host paths")!.status).toBe("warn"); // detected: null in tests
  });
});

describe("settings schema (#9)", () => {
  test("every setting with value and source (default/env/ui/detected); env-only secrets masked; updates validated by schema", async () => {
    const c = setup();
    await c.login();
    const view = async () => Object.fromEntries(((await c.j("GET", "/api/settings/schema")).body as any[]).map((d) => [d.env, d]));
    let v = await view();
    expect(v.GLOBAL_MAX_RUNNERS).toMatchObject({ editable: true, type: "int", value: 4, source: "default" });
    expect(v.DATA_DIR).toBeUndefined(); // internal plumbing isn't shown
    expect(v.SECRET_KEY).toMatchObject({ editable: false, value: "" });
    await c.j("PUT", "/api/settings", { globalMaxRunners: "6", autoAddNewRepos: "true", pollInterval: 2.7, nope: 1 });
    v = await view();
    expect(v.GLOBAL_MAX_RUNNERS).toMatchObject({ value: 6, source: "ui" });
    expect(v.AUTO_ADD_NEW_REPOS).toMatchObject({ value: true, source: "ui" });
    expect(v.POLL_INTERVAL.value).toBe(2);
    expect((await c.j("PUT", "/api/settings", { cacheTtlDays: -1 })).body.error).toBe("invalid cacheTtlDays");
  });

  test("sources: env-provided values and detected host paths are labelled", async () => {
    const cfg = testConfig({ SECRET_KEY: "k" });
    const store = testStore();
    const logs = new LogBus();
    const exec = new FakeExec();
    const fetch = new FakeFetch();
    const gh = new GitHub(fetch.fn, "https://api");
    const docker = new Docker(exec);
    const app = new GitHubApp(store, gh, fetch.fn);
    const tokens = new Tokens(store, app);
    const orch = new Orchestrator({ cfg, store, docker, gh, logs, exec, fetch: fetch.fn, alert: async () => {}, tokens });
    const watcher = new Watcher({ store, gh, orch, logs, alert: async () => {}, tokens });
    const handle = createHandler({ cfg, store, orch, watcher, gh, docker, logs, exec, fetch: fetch.fn, tokens, app, indexHtml: "", appJs: "", detected: { hostTmpDir: cfg.hostTmpDir }, envSet: new Set(["SECRET_KEY", "POLL_INTERVAL"]) });
    await store.setPassword("password123");
    const login = await handle(new Request("http://x/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "password123" }) }), { timeout() {} });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const res = await handle(new Request("http://x/api/settings/schema", { headers: { cookie } }), { timeout() {} });
    const v = Object.fromEntries(((await res.json()) as any[]).map((d) => [d.env, d]));
    expect(v.SECRET_KEY).toMatchObject({ value: "(set)", source: "env" });
    expect(v.POLL_INTERVAL.source).toBe("env");
    expect(v.HOST_TMP_DIR.source).toBe("detected");
    expect(v.HOST_DATA_DIR.source).toBe("default");
  });
});

describe("secrets never leave the server (#9)", () => {
  test("GET /api/settings and the schema mask the webhook secret", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/settings")).body.webhookSecret).toBe("");
    c.store.updateSettings({ webhookSecret: "hunter2" });
    expect((await c.j("GET", "/api/settings")).body.webhookSecret).toBe("(set)");
    const v = ((await c.j("GET", "/api/settings/schema")).body as any[]).find((d) => d.env === "WEBHOOK_SECRET");
    expect(v.value).toBe("(set)");
    expect(JSON.stringify((await c.j("GET", "/api/settings/schema")).body)).not.toContain("hunter2");
  });
});

describe("audit log (#23)", () => {
  test("records mutating calls and login attempts with redacted bodies; never GETs, webhooks or anonymous calls", async () => {
    const c = setup();
    await c.store.setPassword("password123");
    await c.j("POST", "/api/auth/login", { password: "wrong" }, { "x-forwarded-for": "203.0.113.9, 10.0.0.1" });
    await c.j("POST", "/api/auth/login", { password: "password123" });
    await c.j("POST", "/api/credentials", { name: "c", token: "ghp_SECRET" });
    await c.j("PUT", "/api/settings", { webhookSecret: "hunter2", pollInterval: 5 });
    await c.j("GET", "/api/status");
    await c.j("POST", "/api/webhooks/github", "{}", { "x-github-event": "ping" });
    const a = (await c.j("GET", "/api/audit")).body as any[];
    expect(a.map((e) => [e.action, e.status])).toEqual([
      ["PUT /api/settings", 200],
      ["POST /api/credentials", 201],
      ["login", 200],
      ["login", 401],
    ]);
    expect(a.at(-1).ip).toBe("203.0.113.9");
    expect(a.at(-1).actor).toBe("admin");
    const all = JSON.stringify(a);
    for (const s of ["ghp_SECRET", "hunter2", "password123", "wrong"]) expect(all).not.toContain(s);
    expect(a[0].detail).toBe('{"webhookSecret":"[redacted]","pollInterval":5}');
    // anonymous mutating calls are rejected and not recorded
    c.setCookie("");
    await c.j("POST", "/api/actions/drain", {});
    await c.login();
    expect(((await c.j("GET", "/api/audit?limit=1")).body as any[])[0].action).toBe("login");
  });

  test("redact: nested secrets, arrays, non-JSON, truncation; requestIP fallback; history is capped", async () => {
    expect(redact('{"a":{"apiKey":"x","list":[{"password":"p"}]},"n":1}')).toBe('{"a":{"apiKey":"[redacted]","list":[{"password":"[redacted]"}]},"n":1}');
    expect(redact('{"token":""}')).toBe('{"token":""}');
    expect(redact("nope")).toBe("");
    expect(redact(JSON.stringify({ x: "y".repeat(2000) })).length).toBe(500);
    const c = setup();
    await c.store.setPassword("password123");
    const res = await c.handle(
      new Request("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: '{"password":"x"}' }),
      { timeout() {}, requestIP: () => ({ address: "192.0.2.7" }) },
    );
    expect(res.status).toBe(401);
    expect(c.store.listAudit()[0]!.ip).toBe("192.0.2.7");
    for (let i = 0; i < 5002; i++) c.store.addAudit({ actor: "a", action: "x", status: 200, ip: "", detail: "" });
    expect(c.store.listAudit(10000).length).toBe(5000);
  });
});

describe("/metrics (#22)", () => {
  test("bearer METRICS_TOKEN or a signed-in session; counts webhook deliveries; queue wait in status", async () => {
    const c = setup();
    expect((await c.call("GET", "/metrics")).status).toBe(401);
    c.cfg.metricsToken = "scrape-me";
    expect((await c.call("GET", "/metrics", undefined, { authorization: "Bearer nope" })).status).toBe(401);
    const ok = await c.call("GET", "/metrics", undefined, { authorization: "Bearer scrape-me" });
    expect(ok.headers.get("content-type")).toContain("text/plain");
    expect(await ok.text()).toContain("ghaar_capacity_max 4");
    c.store.updateSettings({ webhookSecret: "whsec" });
    const ping = await c.call("POST", "/api/webhooks/github", "{}", { "x-github-event": "ping", "x-hub-signature-256": `sha256=${hmacSha256Hex("whsec", "{}")}` });
    expect(ping.status).toBe(200);
    c.store.addJob({ target: "o/r", jobName: "x", profile: "universal", runner: "r", startedAt: 1, finishedAt: 2, durationSec: 1, status: "succeeded", exitCode: 0, log: "" });
    c.cfg.metricsToken = undefined;
    await c.login();
    const text = await (await c.call("GET", "/metrics")).text();
    expect(text).toContain("ghaar_webhook_deliveries_total 1");
    expect(text).toContain('ghaar_jobs_total{status="succeeded"} 1');
    expect((await c.j("GET", "/api/status")).body.queueWait).toEqual({ p50: null, p95: null, n: 0 });
  });

  test("webhook payload created_at reaches the queue-wait metric", async () => {
    const c = setup();
    c.store.updateSettings({ webhookSecret: "whsec" });
    let got: any;
    c.watcher.jobQueued = (job) => ((got = job), null);
    const raw = '{"action":"queued","workflow_job":{"id":1,"run_id":2,"name":"b","labels":["self-hosted-autoscale"],"created_at":"2026-01-01T00:00:00Z"},"repository":{"full_name":"o/r"}}';
    await c.call("POST", "/api/webhooks/github", raw, { "x-github-event": "workflow_job", "x-hub-signature-256": `sha256=${hmacSha256Hex("whsec", raw)}` });
    expect(got.createdAt).toBe(Date.parse("2026-01-01T00:00:00Z"));
  });
});

describe("/badge.svg (#47)", () => {
  test("badge svg reflects capacity and is disabled by default", async () => {
    const c = setup();
    expect((await c.call("GET", "/badge.svg")).status).toBe(404);
    c.cfg.metricsToken = "scrape-me";
    expect((await c.call("GET", "/badge.svg?token=nope")).status).toBe(404);
    const tok = await c.call("GET", "/badge.svg?token=scrape-me");
    expect(tok.headers.get("content-type")).toBe("image/svg+xml");
    expect(await tok.text()).toContain(">0/4 busy</text>");
    c.cfg.metricsToken = undefined;
    expect((await c.call("GET", "/badge.svg?token=")).status).toBe(404);
    c.store.updateSettings({ publicBadge: true });
    const st = c.orch.status();
    c.orch.status = () => ({ ...st, capacity: { ...st.capacity, active: 4, max: 4 } });
    const full = await (await c.call("GET", "/badge.svg")).text();
    expect(full).toContain(">4/4 busy</text>");
    expect(full).toContain("#fe7d37");
    c.orch.status = () => ({ ...st, draining: true });
    expect(await (await c.call("GET", "/badge.svg")).text()).toContain(">draining</text>");
    c.store.updateSettings({ publicBadge: false });
    await c.login();
    expect((await c.call("GET", "/badge.svg")).status).toBe(200);
  });
});

describe("/api/usage (#43)", () => {
  test("report and CSV over the last N days, at the configured hosted price", async () => {
    const c = setup();
    expect((await c.call("GET", "/api/usage")).status).toBe(401);
    await c.login();
    const job = { jobName: "x", profile: "universal", runner: "r", startedAt: 0, durationSec: 120, status: "succeeded" as const, exitCode: 0, log: "" };
    c.store.addJob({ ...job, target: "o/r", finishedAt: Date.now() });
    c.store.addJob({ ...job, target: "o/old", finishedAt: Date.now() - 40 * 86_400_000 });
    c.store.updateSettings({ hostedPricePerMinute: "0.5" });
    expect((await c.j("PUT", "/api/settings", { hostedPricePerMinute: "free" })).status).toBe(400);
    const r = (await c.j("GET", "/api/usage")).body;
    expect(r).toMatchObject({ days: 30, pricePerMinute: 0.5, totals: [{ target: "o/r", jobs: 1, minutes: 2, hostedCost: 1 }] });
    expect((await c.j("GET", "/api/usage?days=60")).body.totals).toHaveLength(2);
    expect((await c.j("GET", "/api/usage?days=0")).status).toBe(400);
    const csv = await c.call("GET", "/api/usage.csv?days=7");
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain("ghaar-usage-7d.csv");
    expect(await csv.text()).toContain(",o/r,universal,1,2,1\n");
  });
});

describe("config export/import (#49)", () => {
  async function seeded() {
    const c = setup();
    await c.login();
    const cred = (await c.j("POST", "/api/credentials", { name: "main-pat", token: "ghp_SECRET" })).body;
    const gpu = (await c.j("POST", "/api/profiles", { name: "gpu", image: "img:1", labels: "gpu", limits: { cpus: "1" }, minStandby: 1 })).body;
    await c.j("POST", "/api/profiles", { name: "iso", isolated: true });
    await c.j("POST", "/api/targets", { kind: "repo", name: "o/r", credentialId: cred.id, profileId: gpu.id, labelAliases: "big", priorityBranches: "main", dailyMinutes: 60, forkPolicy: "profile", forkProfileId: c.store.listProfiles().find((p) => p.name === "iso")!.id });
    await c.j("POST", "/api/targets", { kind: "org", name: "acme", credentialId: cred.id });
    c.store.updateSettings({ webhookSecret: "whsec-SECRET", globalMaxRunners: 6, maintenanceWindows: "Sun 03:00-04:00" });
    return c;
  }
  const imp = (c: Awaited<ReturnType<typeof seeded>>, body: string, dry = false) => c.j("POST", `/api/config/import${dry ? "?dryRun=1" : ""}`, body);

  test("secrets never exported", async () => {
    const c = await seeded();
    const res = await c.call("GET", "/api/config/export");
    expect(res.headers.get("content-type")).toContain("application/yaml");
    const yaml = await res.text();
    expect(yaml).toStartWith("# GHAAR config");
    expect(yaml).not.toContain("SECRET");
    expect(yaml).not.toContain("webhookSecret");
    expect(yaml).toContain("credential: main-pat");
    const doc = (await c.j("GET", "/api/config/export?format=json")).body;
    expect(Object.keys(doc.settings)).not.toContain("webhookSecret");
    expect(doc.targets[0]).toMatchObject({ name: "acme", profile: "universal", forkProfile: null });
    expect(doc.targets[1]).toMatchObject({ name: "o/r", profile: "gpu", forkProfile: "iso", priorityBranches: ["main"], dailyMinutes: 60 });
  });

  test("export/import roundtrip", async () => {
    const a = await seeded();
    const yaml = await (await a.call("GET", "/api/config/export")).text();
    // same install: nothing to change
    expect((await imp(a, yaml)).body).toEqual({ dryRun: false, changes: [] });
    // fresh install with the credential added by hand
    const b = setup();
    await b.login();
    await b.j("POST", "/api/credentials", { name: "main-pat", token: "ghp_other" });
    const r = await imp(b, yaml);
    expect(r.status).toBe(200);
    expect(r.body.changes).toContainEqual({ kind: "profile", name: "gpu", action: "create" });
    expect(r.body.changes).toContainEqual({ kind: "target", name: "o/r", action: "create" });
    expect(r.body.changes).toContainEqual({ kind: "setting", name: "globalMaxRunners", action: "update" });
    expect((await b.j("GET", "/api/config/export?format=json")).body).toEqual((await a.j("GET", "/api/config/export?format=json")).body);
    expect(b.store.getSettings().webhookSecret).toBe(""); // secrets untouched
  });

  test("dry-run diff", async () => {
    const c = await seeded();
    const doc = (await c.j("GET", "/api/config/export?format=json")).body;
    doc.settings.globalMaxRunners = 8;
    doc.profiles.find((p: any) => p.name === "gpu").image = "img:2";
    doc.profiles.push({ name: "new" });
    doc.targets.find((t: any) => t.name === "acme").maxConcurrency = 3;
    doc.targets.push({ kind: "repo", name: "o/new", credential: "main-pat", profile: "new" });
    const before = JSON.stringify((await c.j("GET", "/api/config/export?format=json")).body);
    const dry = await imp(c, JSON.stringify(doc), true);
    expect(dry.body).toEqual({
      dryRun: true,
      changes: [
        { kind: "setting", name: "globalMaxRunners", action: "update" },
        { kind: "profile", name: "gpu", action: "update" },
        { kind: "profile", name: "new", action: "create" },
        { kind: "target", name: "acme", action: "update" },
        { kind: "target", name: "o/new", action: "create" },
      ],
    });
    expect(JSON.stringify((await c.j("GET", "/api/config/export?format=json")).body)).toBe(before); // nothing applied
    expect((await imp(c, JSON.stringify(doc))).body.changes).toHaveLength(5);
    expect(c.store.getSettings().globalMaxRunners).toBe(8);
  });

  test("invalid files are rejected whole", async () => {
    const c = await seeded();
    const before = JSON.stringify((await c.j("GET", "/api/config/export?format=json")).body);
    const bad = async (body: string, msg: string) => {
      const r = await imp(c, body);
      expect(r.status).toBe(400);
      expect(r.body.error).toContain(msg);
    };
    await bad("a: [", "not valid YAML/JSON");
    await bad("- 1", "must be a YAML/JSON object");
    await bad("version: 2", "unsupported config version 2");
    await bad("version: 1\nsettings: [1]", "settings must be an object");
    await bad("version: 1\nsettings: { webhookSecret: x }", "unknown or secret settings: webhookSecret");
    await bad("version: 1\nprofiles: [1]", "profiles must be a list of objects");
    await bad("version: 1\nprofiles: { a: 1 }", "profiles must be a list of objects");
    await bad("version: 1\nsettings: { globalMaxRunners: 9 }\ntargets: [{ kind: repo, name: o/x, credential: nope }]", 'credential "nope" does not exist here');
    await bad("version: 1\ntargets: [{ kind: repo, name: o/x, credential: main-pat, profile: ghost }]", 'target o/x: unknown profile "ghost"');
    await bad("version: 1\ntargets: [{ kind: repo, name: o/x, credential: main-pat, forkPolicy: profile, forkProfile: ghost }]", 'unknown profile "ghost"');
    await bad("version: 1\nprofiles: [{ name: '' }]", "name is required");
    expect(JSON.stringify((await c.j("GET", "/api/config/export?format=json")).body)).toBe(before);
    expect(c.store.getSettings().globalMaxRunners).toBe(6); // rolled back with the failing target
    // minimal valid file: no settings, profiles or targets
    expect((await imp(c, "version: 1")).body).toEqual({ dryRun: false, changes: [] });
    // YAML may be posted as application/yaml (what the UI and curl --data-binary send); text/plain is refused (CSRF)
    expect((await c.call("POST", "/api/config/import?dryRun=1", "version: 1", { "content-type": "application/yaml" })).status).toBe(200);
    expect((await c.call("POST", "/api/config/import", "version: 1", { "content-type": "text/plain" })).status).toBe(415);
    expect((await c.call("POST", "/api/settings/test-alert", "{}", { "content-type": "application/yaml" })).status).toBe(415);
  });
});

describe("/api/nodes (#15)", () => {
  test("add (join command), list, edit, rotate, remove; needs the registry", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/nodes")).status).toBe(404); // no registry wired
    const { NodeRegistry } = await import("../src/nodes.ts");
    const nodes = new NodeRegistry({ store: c.store, orch: c.orch, logs: c.logs, alert: async () => {}, version: "1" });
    const handle = createHandler({ cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app, nodes, indexHtml: "", appJs: "", detected: null });
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await handle(new Request(`http://ghaar.lan:8080${path}`, { method, headers: { "content-type": "application/json", cookie: c.getCookie(), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), c.server);
      return { status: r.status, body: await r.json() };
    };
    const add = await call("POST", "/api/nodes", { name: "gpu-box", labels: "gpu, cuda", maxRunners: 3 }, { "x-forwarded-proto": "https", "x-forwarded-host": "ci.example.com" });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ name: "gpu-box", labels: ["gpu", "cuda"], maxRunners: 3, joinPending: true });
    expect(add.body.joinToken).toMatch(/^ghaarjoin_/);
    expect(add.body.joinCommand).toContain(`ghaar agent --join https://ci.example.com --token ${add.body.joinToken}`);
    expect(add.body.joinCommand).toContain("--name ghaar_agent"); // must not start with ghaar- (hygiene)
    expect(add.body.joinCommand).toContain(c.cfg.agentImage);
    expect((await call("POST", "/api/nodes", { name: "gpu-box" })).status).toBe(409);
    expect((await call("POST", "/api/nodes", { name: "Bad Name" })).body.error).toContain("node name");
    expect((await call("POST", "/api/nodes", { name: "local" })).status).toBe(400);
    expect((await call("POST", "/api/nodes", { name: "x", labels: "bad label" })).status).toBe(400);
    await c.orch.manualSpawn(c.store.universalProfile().id);
    const list = await call("GET", "/api/nodes");
    expect(list.body.local).toEqual({ max: 4, labels: ["x64"], runners: 1, coldStartSec: null });
    expect(list.body.nodes[0]).toMatchObject({ name: "gpu-box", online: false, runners: 0 });
    expect(JSON.stringify(list.body)).not.toContain("ghaarjoin_");
    const id = add.body.id;
    // plain request host when not proxied
    const rot = await call("POST", `/api/nodes/${id}/rejoin`);
    expect(rot.body.joinCommand).toContain("--join http://ghaar.lan:8080 --token ghaarjoin_");
    expect(c.store.authenticateNode(add.body.joinToken)).toBeNull();
    expect((await call("POST", "/api/nodes/999/rejoin")).status).toBe(404);
    expect((await call("PUT", `/api/nodes/${id}`, { labels: ["gpu"], maxRunners: 1, enabled: false })).body).toMatchObject({ labels: ["gpu"], maxRunners: 1, enabled: false });
    expect((await call("PUT", "/api/nodes/999", {})).status).toBe(404);
    // opt-in standby (#17): form string or object; known profiles, whole numbers, within the node's slots
    expect((await call("PUT", `/api/nodes/${id}`, { labels: [], maxRunners: 3, standby: "universal=2" })).body.standby).toEqual({ universal: 2 });
    expect((await call("PUT", `/api/nodes/${id}`, { labels: [], maxRunners: 3, standby: { universal: 0 } })).body.standby).toEqual({});
    expect((await call("PUT", `/api/nodes/${id}`, { labels: [], maxRunners: 3, standby: "" })).body.standby).toEqual({});
    for (const [standby, msg] of [
      ["universal=4", "exceeds the node's max runners"],
      [{ __proto__: 1, constructor: 1 }, "unknown profile"],
      ["nope=1", 'unknown profile "nope"'],
      ["universal=-1", "standby for universal"],
      ["universal=1.5", "standby for universal"],
      ["universal", "standby for universal"],
      [{ ["x".repeat(500)]: 1 }, "unknown profile"],
    ] as const) {
      const r = await call("PUT", `/api/nodes/${id}`, { labels: [], maxRunners: 3, standby });
      expect(r.status).toBe(400);
      expect(r.body.error).toContain(msg);
      expect(r.body.error.length).toBeLessThan(120); // no echoing of huge input
    }
    expect((await call("PATCH", `/api/nodes/${id}`, {})).status).toBe(404);
    expect((await call("GET", "/api/nodes/abc")).status).toBe(404);
    expect((await call("DELETE", `/api/nodes/${id}`)).body).toEqual({ ok: true });
    expect((await call("DELETE", `/api/nodes/${id}`)).status).toBe(404);
  });
});

describe("debug terminal (#20)", () => {
  test("terminal websocket requires session and records audit entry", async () => {
    const cfg = testConfig({ HOOKS_DIR: HOOKS });
    seedRunnerDist(cfg);
    const store = testStore();
    const exec = new FakeExec();
    const fetch = new FakeFetch();
    const logs = new LogBus();
    const docker = new Docker(exec);
    const gh = new GitHub(fetch.fn, "https://api");
    const app = new GitHubApp(store, gh, fetch.fn, Date.now, "https://api", "https://gh");
    const tokens = new Tokens(store, app);
    const orch = new Orchestrator({ cfg, store, docker, gh, logs, exec, fetch: fetch.fn, alert: async () => {}, tokens });
    const watcher = new Watcher({ store, gh, orch, logs, alert: async () => {}, tokens });
    const typed: string[] = [];
    const spawn: SpawnPty = (_cmd, out) => {
      out("$ ");
      return { write: (x) => (typed.push(x), out(`ran ${x}`)), kill: () => {}, done: new Promise(() => {}) };
    };
    const debug = new DebugSessions({ docker, dockerBin: "docker", cleanup: async () => {}, log: () => {}, spawn });
    const s = (await debug.keep("ghaar-failed", 5, "o/r", "build"))!;
    const handle = createHandler({ cfg, store, orch, watcher, gh, docker, logs, exec, fetch: fetch.fn, tokens, app, debug, indexHtml: "", appJs: "", detected: null });
    const noop = { open: () => {}, message: () => {}, close: () => {} };
    const server = Bun.serve<TermSocket["data"]>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => handle(req, { timeout: () => {}, upgrade: (r, o) => srv.upgrade(r, o as never), requestIP: (r) => srv.requestIP(r) }),
      websocket: websocketHandlers(noop as never, new Terminals(debug, store.addAudit.bind(store))) as never,
    });
    try {
      const base = `127.0.0.1:${server.port}`;
      const path = `/api/debug/${s.id}/terminal`;
      const session = `ghaar_session=${store.createSession()}`;
      const apiToken = store.createApiToken("ci").token;
      const ws = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
      const get = (p: string, h: Record<string, string>) => fetch_(`http://${base}${p}`, { headers: h });
      const fetch_ = globalThis.fetch;
      // not an upgrade → 426; no session → 401; API token is not enough → 401
      expect((await get(path, { cookie: session, origin: `http://${base}` })).status).toBe(426);
      expect((await get(path, { ...ws, origin: `http://${base}` })).status).toBe(401);
      expect((await get(path, { ...ws, authorization: `Bearer ${apiToken}`, origin: `http://${base}` })).status).toBe(401);
      // cross-site WebSocket hijacking: wrong or missing Origin → 403
      expect((await get(path, { ...ws, cookie: session, origin: "https://evil.example" })).status).toBe(403);
      expect((await get(path, { ...ws, cookie: session })).status).toBe(403);
      expect((await get(path, { ...ws, cookie: session, origin: "not a url" })).status).toBe(403);
      // unknown session → 404
      expect((await get("/api/debug/deadbeefdeadbeef/terminal", { ...ws, cookie: session, origin: `http://${base}` })).status).toBe(404);
      // a real browser-style connection works and every command is audited
      const sock = new WebSocket(`ws://${base}${path}`, { headers: { cookie: session, origin: `http://${base}` } } as never);
      const got: string[] = [];
      sock.onmessage = (e) => got.push(String(e.data));
      await new Promise((r) => (sock.onopen = r));
      sock.send("id");
      await until(() => got.join("").includes("ran id"));
      sock.close();
      await until(() => store.listAudit().some((a) => a.action === "debug terminal closed"));
      const actions = store.listAudit().map((a) => [a.action, a.detail]);
      expect(actions).toContainEqual(["debug terminal opened", s.id]);
      expect(actions).toContainEqual(["debug command", `${s.id}: id`]);
      expect(typed).toEqual(["id\n"]);
      // list + release over the authenticated API (API tokens may release)
      const api = (m: string, p: string) => fetch_(`http://${base}${p}`, { method: m, headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" } });
      expect(await (await api("GET", "/api/debug")).json()).toMatchObject([{ id: s.id, target: "o/r", jobName: "build" }]);
      expect((await api("POST", `/api/debug/${s.id}/release`)).status).toBe(200);
      expect((await api("POST", `/api/debug/${s.id}/release`)).status).toBe(404);
      expect(await (await api("GET", "/api/debug")).json()).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});

describe("LAN actions/cache (#21)", () => {
  test("<token>.ghaar-cache hosts are token-authenticated (no session), 404 when disabled; /api/cache reports stats; URL setting validated", async () => {
    const c = setup();
    // no cache server wired → 404, never the UI or the session check
    const none = await c.handle(new Request(`http://${"a".repeat(32)}.ghaar-cache:18080/api/status`), c.server);
    expect(none.status).toBe(404);
    const cfg = testConfig({ HOOKS_DIR: HOOKS });
    const store = testStore();
    const exec = new FakeExec();
    const fetch = new FakeFetch();
    const gh = new GitHub(fetch.fn, "https://api");
    const app = new GitHubApp(store, gh, fetch.fn, Date.now, "https://api", "https://gh");
    const tokens = new Tokens(store, app);
    const logs = new LogBus();
    const orch = new Orchestrator({ cfg, store, docker: new Docker(exec), gh, logs, exec, fetch: fetch.fn, alert: async () => {}, tokens });
    const cache = new CacheServer({ dir: tempDir(), settings: store.getSettings.bind(store), scope: (t) => (t === "a".repeat(32) ? "o/r" : null), log: () => {} });
    const watcher = new Watcher({ store, gh, orch, logs, alert: async () => {}, tokens });
    const handle = createHandler({ cfg, store, orch, watcher, gh, docker: new Docker(exec), logs, exec, fetch: fetch.fn, tokens, app, cache, indexHtml: "", appJs: "", detected: null });
    const srv = { timeout: () => {} };
    const rpc = (token: string) =>
      handle(new Request(`http://${token}.ghaar-cache:18080/twirp/github.actions.results.api.v1.CacheService/GetCacheEntryDownloadURL`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "k", version: "v" }) }), srv);
    expect(await (await rpc("a".repeat(32))).json()).toEqual({ ok: false, signed_download_url: "", matched_key: "" });
    expect((await rpc("f".repeat(32))).status).toBe(404);
    // a cache host never reaches the UI or the API, even for API paths
    expect((await handle(new Request(`http://${"f".repeat(32)}.ghaar-cache/api/status`), srv)).status).toBe(404);
    // stats on the Cache tab (session required)
    const session = `ghaar_session=${store.createSession()}`;
    exec.on((x) => (x[0] === "du" ? { stdout: "0\tx" } : undefined));
    const stats = async () => (await (await handle(new Request("http://ghaar.lan/api/cache", { headers: { cookie: session } }), srv)).json()).actionsCache;
    expect(await stats()).toMatchObject({ enabled: false, entries: 0, misses: 1, maxBytes: 10 * 1024 ** 3 });
    store.updateSettings({ localCacheUrl: "http://127.0.0.1:18080" });
    expect((await stats()).enabled).toBe(true);
    store.updateSettings({ localCacheUrl: "http://[::1]:8080" });
    // the URL setting must be a bare origin (it's put in front of runner tokens)
    for (const bad of ["ftp://x", "not a url", "http://u:p@x", "http://x/path", "http://x?q=1", "http://x#f", "http://ghaar.lan:8080"]) expect(() => store.updateSettings({ localCacheUrl: bad })).toThrow("localCacheUrl must");
    store.updateSettings({ localCacheUrl: "" });
    expect(store.getSettings().localCacheUrl).toBe("");
  });
});

describe("users and roles (#24)", () => {
  function withRoles() {
    const c = setup();
    const as = (role: "viewer" | "operator" | "admin", login = `${role}-user`) => {
      const cookie = `ghaar_session=${c.store.createSession(login, role)}`;
      return async (method: string, path: string, body?: unknown) => {
        const r = await c.handle(
          new Request(`http://localhost${path}`, { method, headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }),
          c.server,
        );
        return { status: r.status, body: await r.json().catch(() => null) };
      };
    };
    return { c, as };
  }

  test("MCP endpoint (#85): tools run as the caller; roles and audit apply", async () => {
    const { c, as } = withRoles();
    const viewer = as("viewer");
    const admin = as("admin", "alice");
    const rpc = (method: string, params?: unknown, id?: number) => ({ jsonrpc: "2.0", method, ...(id === undefined ? {} : { id }), ...(params === undefined ? {} : { params }) });
    expect((await viewer("POST", "/api/mcp", rpc("tools/list", undefined, 1))).body.result.tools.length).toBeGreaterThan(5);
    const st = await viewer("POST", "/api/mcp", rpc("tools/call", { name: "status" }, 2));
    expect(st.body.result.isError).toBe(false);
    expect(JSON.parse(st.body.result.content[0].text).capacity).toBeDefined();
    const denied = await viewer("POST", "/api/mcp", rpc("tools/call", { name: "drain" }, 3));
    expect(denied.body.result).toMatchObject({ isError: true });
    expect(c.orch.draining).toBe(false);
    const ok = await admin("POST", "/api/mcp", rpc("tools/call", { name: "drain" }, 4));
    expect(ok.body.result.isError).toBe(false);
    expect(c.orch.draining).toBe(true);
    expect(c.store.listAudit().find((a) => a.action === "POST /api/actions/drain" && a.status === 200)!.actor).toBe("mcp:github:alice");
    expect((await admin("POST", "/api/mcp", rpc("notifications/initialized"))).status).toBe(202);
    const bad = await c.handle(new Request("http://localhost/api/mcp", { method: "POST", headers: { cookie: `ghaar_session=${c.store.createSession("a", "admin")}`, "content-type": "application/json" }, body: "{nope" }), c.server);
    const badBody = await bad.json();
    expect(badBody.error.code).toBe(-32700);
    expect((await c.handle(new Request("http://localhost/api/mcp", { method: "POST", body: "{}" }), c.server)).status).toBe(401); // not signed in
  });

  test("role matrix: viewer cannot mutate, operator cannot edit settings", async () => {
    const { c, as } = withRoles();
    const viewer = as("viewer");
    const operator = as("operator");
    const admin = as("admin", "alice");
    // everyone can read the dashboard; auth state reports who and what
    for (const who of [viewer, operator, admin]) expect((await who("GET", "/api/status")).status).toBe(200);
    expect((await viewer("GET", "/api/auth/state")).body.user).toEqual({ name: "github:viewer-user", role: "viewer" });
    // viewer: no actions, no settings, no secrets-adjacent reads
    for (const [m, p, b] of [["POST", "/api/actions/drain", {}], ["PUT", "/api/settings", { pollInterval: 9 }], ["POST", "/api/targets", {}], ["DELETE", "/api/profiles/1", {}]] as const) {
      const r = await viewer(m, p, b);
      expect(r.status).toBe(403);
      expect(r.body.error).toContain("needs the");
    }
    for (const p of ["/api/tokens", "/api/audit", "/api/credentials", "/api/config/export"]) expect((await viewer("GET", p)).status).toBe(403);
    // operator: day-to-day actions yes, configuration no
    expect((await operator("POST", "/api/actions/drain", {})).status).toBe(200);
    expect((await operator("POST", "/api/actions/resume", {})).status).toBe(200);
    expect((await operator("PUT", "/api/settings", { pollInterval: 9 })).body.error).toBe("this needs the admin role (you are operator)");
    expect((await operator("POST", "/api/tokens", { name: "x" })).status).toBe(403);
    expect((await operator("PUT", "/api/github-app/oauth-secret", { secret: "x".repeat(40) })).status).toBe(403);
    // admin (GitHub-signed-in) can configure, and is audited under their login
    expect((await admin("PUT", "/api/settings", { pollInterval: 9 })).status).toBe(200);
    expect(c.store.listAudit()[0]).toMatchObject({ actor: "github:alice", action: "PUT /api/settings", status: 200 });
    // denied attempts are audited too
    expect(c.store.listAudit().some((a) => a.actor === "github:viewer-user" && a.status === 403)).toBe(true);
    // logout works for every role
    expect((await viewer("POST", "/api/auth/logout", {})).status).toBe(200);
  });

  test("Sign in with GitHub: state-checked callback creates a session with the mapped role; unmapped users refused", async () => {
    const c = setup();
    const ids: Record<string, { login: string; orgs: string[]; teams: string[] }> = {
      carol: { login: "carol", orgs: ["acme"], teams: ["acme/sre"] },
      mallory: { login: "mallory", orgs: ["evil"], teams: [] },
    };
    const calls: string[] = [];
    const handle = createHandler({
      ...(c as any).deps,
      cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app,
      indexHtml: "", appJs: "", detected: null,
      githubLogin: {
        authorizeUrl: (id: string, state: string, cb: string) => `https://gh/login/oauth/authorize?client_id=${id}&state=${state}&redirect_uri=${encodeURIComponent(cb)}`,
        identify: async (code: string, _id: string, secret: string, cb: string) => {
          calls.push(`${code} ${secret} ${cb}`);
          if (!ids[code]) throw new Error("GitHub sign-in failed: bad_verification_code");
          return ids[code]!;
        },
      } as any,
    });
    const get = (path: string, cookie = "", headers: Record<string, string> = {}) => handle(new Request(`http://ghaar.lan:8080${path}`, { headers: { ...(cookie ? { cookie } : {}), ...headers } }), c.server);
    // not set up → 404, and the login page doesn't offer it
    expect((await get("/api/auth/github")).status).toBe(404);
    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "Iv1.abc", pem: "x", htmlUrl: "https://gh/apps/s", clientSecret: "sec" });
    expect((await (await get("/api/auth/state")).json()).githubLogin).toBe(false); // no role map yet
    c.store.updateSettings({ githubRoleMap: "acme/sre=operator, alice=admin" });
    expect((await (await get("/api/auth/state")).json()).githubLogin).toBe(true);
    // start: state cookie (HttpOnly, scoped) + redirect with the same state and our callback URL
    const start = await get("/api/auth/github", "", { "x-forwarded-proto": "https", "x-forwarded-host": "ghaar.example" });
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location")!);
    const state = loc.searchParams.get("state")!;
    expect(state).toMatch(/^[a-f0-9]{32}$/);
    expect(loc.searchParams.get("redirect_uri")).toBe("https://ghaar.example/api/auth/github/callback");
    const sc = start.headers.get("set-cookie")!;
    expect(sc).toContain(`ghaar_oauth=${state}`);
    expect(sc).toContain("HttpOnly");
    expect(sc).toContain("Path=/api/auth/github");
    expect(sc).toContain("Secure");
    const oauth = `ghaar_oauth=${state}`;
    // CSRF: missing / wrong state → refused, no session
    for (const [q, cookie] of [[`?code=carol&state=${state}`, ""], [`?code=carol&state=${"0".repeat(32)}`, oauth], [`?code=carol`, oauth]] as const) {
      const r = await get(`/api/auth/github/callback${q}`, cookie);
      expect(r.headers.get("location")).toBe("/#login:error");
      expect(r.headers.get("set-cookie")).not.toContain("ghaar_session=");
    }
    expect(calls).toEqual([]); // never exchanged a code without a matching state
    // malformed code / GitHub error
    expect((await get(`/api/auth/github/callback?code=${encodeURIComponent("a b")}&state=${state}`, oauth)).headers.get("location")).toBe("/#login:error");
    expect((await get(`/api/auth/github/callback?code=nobody&state=${state}`, oauth)).headers.get("location")).toBe("/#login:error");
    // unmapped user → denied, no session
    const denied = await get(`/api/auth/github/callback?code=mallory&state=${state}`, oauth);
    expect(denied.headers.get("location")).toBe("/#login:denied");
    expect(denied.headers.get("set-cookie")).not.toContain("ghaar_session=");
    // mapped via team → operator session; the state cookie is cleared
    const ok = await get(`/api/auth/github/callback?code=carol&state=${state}`, oauth);
    expect(ok.headers.get("location")).toBe("/");
    const cookies = ok.headers.getSetCookie();
    expect(cookies.some((x) => x.startsWith("ghaar_oauth=;") && x.includes("Max-Age=0"))).toBe(true);
    const session = cookies.find((x) => x.startsWith("ghaar_session="))!.split(";")[0]!;
    expect(calls.at(-1)).toBe("carol sec http://ghaar.lan:8080/api/auth/github/callback");
    const st = await (await get("/api/auth/state", session)).json();
    expect(st.user).toEqual({ name: "github:carol", role: "operator" });
    // audit: denials and the sign-in
    const audit = c.store.listAudit();
    expect(audit.some((a) => a.actor === "github:carol" && a.action === "github sign-in" && a.detail === "role operator")).toBe(true);
    expect(audit.some((a) => a.action === "github sign-in" && a.status === 403 && a.detail.includes("mallory: no role"))).toBe(true);
    expect(audit.some((a) => a.detail === "state mismatch")).toBe(true);
    // the debug terminal is admin-only even for a signed-in operator
    const term = await handle(new Request("http://ghaar.lan:8080/api/debug/abcd1234/terminal", { headers: { cookie: session, upgrade: "websocket", origin: "http://ghaar.lan:8080" } }), { ...c.server, upgrade: () => true });
    expect(term.status).toBe(403);
  });

  test("OAuth client secret for existing apps: admin sets/clears it; validated; never returned", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("PUT", "/api/github-app/oauth-secret", { secret: "x".repeat(40) })).status).toBe(409); // no app
    c.store.setGitHubApp({ id: 1, slug: "s", clientId: "Iv1.abc", pem: "x", htmlUrl: "https://gh/apps/s" });
    expect((await c.j("PUT", "/api/github-app/oauth-secret", { secret: "not valid!" })).status).toBe(400);
    expect((await c.j("PUT", "/api/github-app/oauth-secret", { secret: "a".repeat(40) })).body).toEqual({ ok: true, githubLogin: true });
    expect(c.store.getGitHubApp()!.clientSecret).toBe("a".repeat(40));
    expect(JSON.stringify((await c.j("GET", "/api/github-app")).body)).not.toContain("a".repeat(40));
    expect((await c.j("PUT", "/api/github-app/oauth-secret", {})).body).toEqual({ ok: true, githubLogin: false });
    expect(c.store.getGitHubApp()!.clientSecret).toBeUndefined();
    // the setting is redacted in the audit log
    expect(c.store.listAudit().find((a) => a.action === "PUT /api/github-app/oauth-secret" && a.status === 200)!.detail).not.toContain("a".repeat(40));
  });
});

describe("egress audit API (#61)", () => {
  test("domains per repo and the generated allowlist; empty without audit", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/egress")).body).toEqual({ domains: [], allowlist: [] });
    const { EgressLog } = await import("../src/egress.ts");
    const log = new EgressLog(tempDir());
    for (const d of ["api.github.com", "objects.githubusercontent.com", "a.githubusercontent.com", "b.githubusercontent.com"]) log.record("o/r", "build", d);
    log.record("o/other", "x", "evil.example");
    const handle = createHandler({ ...(c as any), cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app, egress: log, indexHtml: "", appJs: "", detected: null });
    const get = async (p: string) => (await handle(new Request(`http://localhost${p}`, { headers: { cookie: `ghaar_session=${c.store.createSession("v", "viewer")}` } }), c.server)).json();
    const r = await get("/api/egress?repo=o/r");
    expect(r.domains.map((d: any) => d.domain).sort()).toEqual(["a.githubusercontent.com", "api.github.com", "b.githubusercontent.com", "objects.githubusercontent.com"]);
    expect(r.allowlist).toEqual(["*.githubusercontent.com", "api.github.com"]);
    expect((await get("/api/egress")).domains).toHaveLength(5); // all repos; viewers may read
  });
});

describe("workflow risk scan API (#63)", () => {
  test("adding a target scans it in the background and never fails because of the scan; results + rescan", async () => {
    const c = setup();
    await c.login();
    const scans: number[] = [];
    const scanner = { scan: async (t: { id: number }) => (scans.push(t.id), Promise.reject(new Error("GitHub down"))) };
    const handle = createHandler({ ...(c as any), cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app, scanner: scanner as never, indexHtml: "", appJs: "", detected: null });
    const call = async (m: string, p: string, b?: unknown) => {
      const r = await handle(new Request(`http://localhost${p}`, { method: m, headers: { cookie: c.getCookie(), "content-type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) }), c.server);
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const cred = c.store.createCredential("x", "ghp_x");
    const add = await call("POST", "/api/targets", { kind: "repo", name: "o/new", credentialId: cred.id });
    expect(add.status).toBe(201); // the scan failing (asynchronously) doesn't matter
    expect(scans).toEqual([add.body.id]);
    expect((await call("GET", `/api/targets/${add.body.id}/scan`)).body).toBeNull();
    c.store.saveScan(add.body.id, { at: 1, repos: 1, findings: [], error: null });
    expect((await call("GET", `/api/targets/${add.body.id}/scan`)).body).toEqual({ at: 1, repos: 1, findings: [], error: null });
    scanner.scan = async (t) => ({ at: 2, repos: 1, findings: [], error: null, id: t.id }) as never;
    expect((await call("POST", `/api/targets/${add.body.id}/scan`, {})).body).toMatchObject({ at: 2 });
    expect((await call("GET", "/api/targets/999/scan")).status).toBe(404);
  });
});

describe("pre-warm API (#79)", () => {
  test("status shows states; adding a target and saving a profile warm in the background; manual pre-warm forces", async () => {
    const c = setup();
    await c.login();
    const warms: [number, string[], boolean][] = [];
    const prewarm = { states: new Map([[1, { state: "ready", at: 1, steps: 2, message: "built" }]]), warm: async (id: number, ts: { name: string }[], force = false) => void warms.push([id, ts.map((t) => t.name), force]) };
    const handle = createHandler({ ...(c as any), cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app, prewarm: prewarm as never, indexHtml: "", appJs: "", detected: null });
    const call = async (m: string, p: string, b?: unknown) => {
      const r = await handle(new Request(`http://localhost${p}`, { method: m, headers: { cookie: c.getCookie(), "content-type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) }), c.server);
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    expect((await call("GET", "/api/status")).body.prewarm).toEqual({ 1: { state: "ready", at: 1, steps: 2, message: "built" } });
    expect((await call("GET", "/api/status")).body.eventLoop).toBeNull(); // no lag monitor in this handler
    expect((await call("GET", "/api/status")).body.storage).toEqual([]);
    const withStorage = createHandler({ ...(c as any), cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app, storage: { checks: [{ name: "storage: tmp dir", status: "ok", detail: "ssd" }, { name: "storage: docker data-root", status: "warn", detail: "hdd", fix: "move it" }] }, indexHtml: "", appJs: "", detected: null });
    const st = await (await withStorage(new Request("http://localhost/api/status", { headers: { cookie: c.getCookie() } }), c.server)).json();
    expect(st.storage).toEqual([{ name: "storage: docker data-root", status: "warn", detail: "hdd", fix: "move it" }]); // only problems
    const cred = c.store.createCredential("x", "ghp_x");
    await call("POST", "/api/targets", { kind: "repo", name: "o/a", credentialId: cred.id });
    await call("POST", "/api/targets", { kind: "repo", name: "o/off", credentialId: cred.id, enabled: false });
    expect(warms[0]).toEqual([1, ["o/a"], false]);
    await call("PUT", "/api/profiles/1", { ...c.store.universalProfile(), autoCommitCache: true });
    expect(warms.at(-1)).toEqual([1, ["o/a"], false]);
    expect((await call("POST", "/api/profiles/1/prewarm", {})).status).toBe(202);
    expect(warms.at(-1)).toEqual([1, ["o/a"], true]);
    expect((await call("POST", "/api/profiles/99/prewarm", {})).status).toBe(404);
    // without a prewarmer (e.g. tests, remote-only setups) the route says so and status has an empty map
    expect((await c.j("POST", "/api/profiles/1/prewarm", {})).status).toBe(404);
    expect((await c.j("GET", "/api/status")).body.prewarm).toEqual({});
  });
});

describe("Actions run viewer API (#82)", () => {
  test("lists runs of the targets' repos (org targets via their repos), run detail with jobs, job log; other repos 404", async () => {
    const c = setup();
    await c.login();
    const cred = c.store.createCredential("x", "ghp_x");
    c.store.createTarget({ kind: "repo", name: "o/r", profileId: 1, credentialId: cred.id, maxConcurrency: 2, minWarm: 0, enabled: true });
    c.store.createTarget({ kind: "org", name: "acme", profileId: 1, credentialId: cred.id, maxConcurrency: 2, minWarm: 0, enabled: true });
    c.store.createTarget({ kind: "repo", name: "o/nocred", profileId: 1, credentialId: null, maxConcurrency: 2, minWarm: 0, enabled: true });
    c.store.createTarget({ kind: "repo", name: "o/off", profileId: 1, credentialId: cred.id, maxConcurrency: 2, minWarm: 0, enabled: false });
    const run = (id: number, at: string) => ({ id, name: "CI", status: "completed", conclusion: "success", created_at: at, head_branch: "main", event: "push" });
    c.fetch.on("GET", /\/orgs\/acme\/repos/, () => jsonRes([{ full_name: "acme/app", archived: false }, { full_name: "acme/broken", archived: false }]));
    c.fetch.on("GET", /\/repos\/o\/r\/actions\/runs\?per_page=30$/, () => jsonRes({ workflow_runs: [run(1, "2026-01-01T00:00:00Z")] }));
    c.fetch.on("GET", /\/repos\/acme\/app\/actions\/runs\?per_page=30$/, () => jsonRes({ workflow_runs: [run(2, "2026-01-02T00:00:00Z")] }));
    c.fetch.on("GET", /\/repos\/acme\/broken\/actions\/runs/, () => jsonRes({ message: "boom" }, 500));
    // an org whose repo listing fails and a credential whose token can't be resolved are skipped
    const bad = c.store.createCredential("bad", "ghp_bad");
    c.store.createTarget({ kind: "org", name: "brokenorg", profileId: 1, credentialId: cred.id, maxConcurrency: 2, minWarm: 0, enabled: true });
    c.store.createTarget({ kind: "repo", name: "o/badtoken", profileId: 1, credentialId: bad.id, maxConcurrency: 2, minWarm: 0, enabled: true });
    c.fetch.on("GET", /\/orgs\/brokenorg\/repos/, () => jsonRes({ message: "down" }, 500));
    const orig = c.tokens.get.bind(c.tokens);
    c.tokens.get = async (id) => (id === bad.id ? Promise.reject(new Error("revoked")) : orig(id));
    const list = await c.j("GET", "/api/runs");
    expect(list.body.map((r: { id: number; repo: string }) => [r.id, r.repo])).toEqual([[2, "acme/app"], [1, "o/r"]]);
    c.tokens.get = orig;
    c.fetch.on("GET", /\/repos\/acme\/app\/actions\/runs\/2$/, () => jsonRes(run(2, "2026-01-02T00:00:00Z")));
    c.fetch.on("GET", /\/repos\/acme\/app\/actions\/runs\/2\/jobs/, () => jsonRes({ jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success", runner_name: "ghaar-1" }] }));
    const detail = await c.j("GET", "/api/runs/acme/app/2");
    expect(detail.body.run.id).toBe(2);
    expect(detail.body.jobs[0]).toMatchObject({ id: 9, ghaar: true });
    c.fetch.on("GET", /\/repos\/o\/r\/actions\/jobs\/9\/logs$/, () => new Response("2026-01-01T00:00:00.0Z ##[group]Run x\n2026-01-01T00:00:00.0Z y\n"));
    expect((await c.j("GET", "/api/runs/o/r/jobs/9/log")).body).toEqual([{ title: "Run x", lines: ["y"] }]);
    expect((await c.j("GET", "/api/runs/other/repo/1")).status).toBe(404);
    c.fetch.on("GET", /\/repos\/o\/r\/actions\/runs\/5$/, () => jsonRes({ message: "nope" }, 500));
    expect((await c.j("GET", "/api/runs/o/r/5")).status).toBe(502);
  });
});

describe("notifications API (#88)", () => {
  test("delivery log and mutes; without a notifier the log is empty and mute 404s", async () => {
    const c = setup();
    await c.login();
    expect((await c.j("GET", "/api/alerts/log")).body).toEqual({ log: [], mutes: {} });
    expect((await c.j("POST", "/api/alerts/mute", { kind: "x" })).status).toBe(404);
    const notifier = new Notifier({ settings: () => ({ alertRoutes: "", alertQuietHours: "" }), send: async () => [] });
    await notifier.notify({ title: "Job failed: a", message: "m" });
    const handle = createHandler({ ...(c as any), cfg: c.cfg, store: c.store, orch: c.orch, watcher: c.watcher, gh: new GitHub(c.fetch.fn, "https://api"), docker: new Docker(c.exec), logs: c.logs, exec: c.exec, fetch: c.fetch.fn, tokens: c.tokens, app: c.app, notifier, indexHtml: "", appJs: "", detected: null });
    const call = async (m: string, p: string, b?: unknown) => {
      const r = await handle(new Request(`http://localhost${p}`, { method: m, headers: { cookie: c.getCookie(), "content-type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) }), c.server);
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    expect((await call("GET", "/api/alerts/log")).body.log[0]).toMatchObject({ title: "Job failed: a", channels: "all" });
    expect((await call("POST", "/api/alerts/mute", {})).status).toBe(400);
    expect((await call("POST", "/api/alerts/mute", { kind: "Job failed", minutes: 99999 })).body).toEqual({ ok: true });
    expect(Object.keys((await call("GET", "/api/alerts/log")).body.mutes)).toEqual(["Job failed"]);
    expect(notifier.mutes.get("Job failed")! - Date.now()).toBeLessThanOrEqual(7 * 24 * 3600_000);
    expect(requiredRole("POST", "/api/alerts/mute")).toBe("operator");
  });
});

describe("right-sizing API (#54)", () => {
  test("groups the job history per target + job and recommends from it", async () => {
    const c = setup();
    await c.login();
    for (let i = 0; i < 5; i++) c.store.addJob({ target: "o/r", jobName: "build", profile: "universal", runner: `r${i}`, startedAt: 1, finishedAt: 2, durationSec: 1, status: "succeeded", exitCode: 0, log: "", resources: { peakCpu: 1, peakMemMb: 1000 } });
    c.store.addJob({ target: "o/r", jobName: "lint", profile: "gone", runner: "x", startedAt: 1, finishedAt: 2, durationSec: 1, status: "succeeded", exitCode: 0, log: "" });
    const r = await c.j("GET", "/api/recommendations");
    expect(r.body).toEqual([expect.objectContaining({ target: "o/r", job: "build", kind: "set-limits", runs: 5 })]);
  });
});

describe("target concurrency (#73)", () => {
  test("target maxConcurrency may exceed GLOBAL_MAX_RUNNERS when nodes add capacity", async () => {
    const c = setup();
    await c.login();
    const cred = c.store.createCredential("x", "ghp_x");
    expect(c.store.getSettings().globalMaxRunners).toBe(4);
    const t = await c.j("POST", "/api/targets", { kind: "repo", name: "o/big", credentialId: cred.id, maxConcurrency: 12 });
    expect(t.body.maxConcurrency).toBe(12);
    expect((await c.j("PUT", `/api/targets/${t.body.id}`, { kind: "repo", name: "o/big", credentialId: cred.id, maxConcurrency: 20 })).body.maxConcurrency).toBe(20);
  });

  test("maxConcurrency is still validated (integer ≥ 1, ≤ 1000)", async () => {
    const c = setup();
    await c.login();
    const cred = c.store.createCredential("x", "ghp_x");
    for (const bad of [0, -3, 1.5, "abc", 1001, 1e9]) {
      const r = await c.j("POST", "/api/targets", { kind: "repo", name: "o/x", credentialId: cred.id, maxConcurrency: bad });
      expect(r.status).toBe(400);
    }
    expect((await c.j("POST", "/api/targets", { kind: "repo", name: "o/x", credentialId: cred.id })).body.maxConcurrency).toBe(2); // default
  });
});
