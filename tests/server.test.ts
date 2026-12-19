import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hmacSha256Hex } from "../src/crypto.ts";
import { Docker } from "../src/docker.ts";
import { GitHub } from "../src/github.ts";
import { LogBus } from "../src/logs.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { createHandler, parseCookies, parseProfileInput } from "../src/server.ts";
import { Watcher } from "../src/watcher.ts";
import { FakeExec, FakeFetch, jsonRes, seedRunnerDist, testConfig, testStore, until } from "./helpers.ts";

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
  const orch = new Orchestrator({ cfg, store, docker, gh, logs, exec, fetch: fetch.fn, alert: async () => {} });
  const watcher = new Watcher({ store, gh, orch, logs, alert: async () => {} });
  const handle = createHandler({ cfg, store, orch, watcher, gh, docker, logs, exec, fetch: fetch.fn, indexHtml: "<html>ui</html>", appJs: "console.log(1)" });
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
  return { cfg, store, exec, fetch, logs, orch, watcher, handle, call, j, login, timeouts, server, getCookie: () => cookie, setCookie: (c: string) => (cookie = c) };
}

describe("helpers", () => {
  test("parseCookies", () => {
    expect(parseCookies(null)).toEqual({});
    expect(parseCookies("a=1; b=x%20y; junk; =z")).toEqual({ a: "1", b: "x y" });
  });
  test("parseProfileInput", () => {
    expect(parseProfileInput({ name: " p ", labels: "a, self-hosted-autoscale, ,b" })).toEqual({
      name: "p", image: "", entrypoint: "", extraFlags: "", labels: ["a", "b"], autoCommitCache: true, minStandby: 0, maxJobMinutes: 60,
    });
    expect(parseProfileInput({ name: "p", labels: ["x"], autoCommitCache: false, minStandby: "2", maxJobMinutes: 5 })).toMatchObject({ labels: ["x"], autoCommitCache: false, minStandby: 2, maxJobMinutes: 5 });
    expect(() => parseProfileInput({})).toThrow("name is required");
    expect(() => parseProfileInput({ name: "p", maxJobMinutes: 0 })).toThrow("maxJobMinutes");
    expect(() => parseProfileInput({ name: "p", minStandby: 1.5 })).toThrow("minStandby");
  });
});

describe("server", () => {
  test("static assets, healthz, 404", async () => {
    const c = setup();
    expect(await (await c.call("GET", "/")).text()).toBe("<html>ui</html>");
    expect((await c.call("GET", "/index.html")).headers.get("content-type")).toContain("text/html");
    const js = await c.call("GET", "/app.js");
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toBe("console.log(1)");
    expect((await c.j("GET", "/healthz")).body).toEqual({ ok: true });
    expect((await c.call("GET", "/nope")).status).toBe(404);
  });

  test("first-boot setup, login, logout, session cookie flags", async () => {
    const c = setup();
    expect((await c.j("GET", "/api/auth/state")).body).toEqual({ setupRequired: true, authenticated: false });
    expect((await c.j("GET", "/api/status")).status).toBe(401);
    expect((await c.j("POST", "/api/auth/setup", { password: "short" })).status).toBe(400);
    expect((await c.j("POST", "/api/auth/setup", "{bad json")).status).toBe(400);
    expect((await c.j("POST", "/api/auth/setup", {})).status).toBe(400);
    const res = await c.call("POST", "/api/auth/setup", { password: "longenough" });
    const sc = res.headers.get("set-cookie")!;
    expect(sc).toContain("HttpOnly");
    expect(sc).toContain("SameSite=Lax");
    expect(sc).not.toContain("Secure");
    expect((await c.j("GET", "/api/auth/state")).body).toEqual({ setupRequired: false, authenticated: true });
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
    expect((await c.j("POST", "/api/actions/spawn", {})).body.ok).toBe(true);
    expect(c.orch.counts().standby).toBe(2);
    expect((await c.j("POST", "/api/actions/spawn", { profileId: 999 })).status).toBe(409);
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
    expect((await c.j("PUT", `/api/profiles/${id}`, { name: "php8" })).body.name).toBe("php8");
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
    expect(t1.body.maxConcurrency).toBe(4); // bounded by global max
    const t2 = await c.j("POST", "/api/targets", { kind: "org", name: "acme", token: "ghp_SECRET2", minWarm: 1, enabled: false });
    expect(t2.body).toMatchObject({ kind: "org", enabled: false, minWarm: 1 });
    expect(c.store.listCredentials().map((x) => x.name)).toEqual(["acme", "shared"]);
    // re-entering a PAT for an existing credential name updates it
    const t2b = await c.j("PUT", `/api/targets/${t2.body.id}`, { kind: "org", name: "acme", token: "ghp_SECRET3", credentialName: "acme" });
    expect(t2b.body.credentialId).toBe(t2.body.credentialId);
    expect(c.store.getToken(t2.body.credentialId)).toBe("ghp_SECRET3");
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
    const job = c.store.addJob({ target: "o/r", jobName: "b", profile: "universal", runner: "ghr-1", startedAt: 1, finishedAt: 2, durationSec: 1, status: "failed", exitCode: 1, log: "Error x" });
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
    expect((await c.j("POST", "/api/settings/test-alert", {})).body).toEqual({ ok: true, errors: [] });
    c.fetch.on("POST", /ntfy/, () => jsonRes({}, 500));
    expect((await c.j("POST", "/api/settings/test-alert", {})).body).toEqual({ ok: false, errors: ["ntfy: HTTP 500"] });
  });

  test("cache listing and clearing", async () => {
    const c = setup();
    await c.login();
    const img = JSON.stringify({ Repository: "ghr-cache/universal", Tag: "latest", Size: "2GB", CreatedAt: "2024-01-01 00:00:00 +0000 UTC" });
    c.exec.on((x) => (x[1] === "image" && x[2] === "ls" ? { stdout: img } : x[0] === "du" ? (x[2]!.endsWith("pkg") ? { code: 1 } : { stdout: `1234\t${x[2]}` }) : undefined));
    const r = await c.j("GET", "/api/cache");
    expect(r.body.images[0]).toMatchObject({ ref: "ghr-cache/universal:latest", size: "2GB", expiresAt: Date.parse("2024-01-01T00:00:00Z") + 7 * 86_400_000 });
    expect(r.body.disk).toEqual({ toolcache: 1234, pkg: 0, actions: 1234 });
    expect((await c.j("POST", "/api/cache/clear", { image: "ubuntu:latest" })).status).toBe(400);
    await c.j("POST", "/api/cache/clear", { image: "ghr-cache/x:latest" });
    expect(c.exec.calls).toContainEqual(["docker", "rmi", "-f", "ghr-cache/x:latest"]);
    const f = join(c.cfg.dataDir, ".cache", "pkg", "npm", "blob");
    mkdirSync(join(c.cfg.dataDir, ".cache", "pkg", "npm"), { recursive: true });
    writeFileSync(f, "x");
    await c.j("POST", "/api/cache/clear", { disk: true });
    expect(existsSync(f)).toBe(false);
    expect(existsSync(join(c.cfg.dataDir, ".cache", "toolcache"))).toBe(true);
    await c.j("POST", "/api/cache/clear", { all: true });
    expect(c.exec.calls).toContainEqual(["docker", "rmi", "-f", "ghr-cache/universal:latest"]);
    expect((await c.j("POST", "/api/cache/clear", {})).body).toEqual({ ok: true });
  });

  test("SSE log stream replays and streams, filters by runner", async () => {
    const c = setup();
    await c.login();
    c.logs.publish("ghr-a", "old a");
    c.logs.publish("ghr-b", "old b");
    const res = await c.call("GET", "/api/logs/stream?runner=ghr-a");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(c.timeouts).toEqual([0]);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    const readUntil = async (s: string) => {
      while (!text.includes(s)) text += dec.decode((await reader.read()).value);
    };
    await readUntil("old a");
    c.logs.publish("ghr-b", "new b");
    c.logs.publish("ghr-a", "new a");
    await readUntil("new a");
    expect(text).toContain(": connected");
    expect(text).not.toContain("old b");
    expect(text).not.toContain("new b");
    await reader.cancel();
    c.logs.publish("ghr-a", "after cancel"); // no throw after unsubscribe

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

  test("GitHub webhook with HMAC verification triggers a targeted poll", async () => {
    const c = setup();
    const payload = (action: string, labels: string[]) => JSON.stringify({ action, workflow_job: { labels }, repository: { full_name: "acme/app" } });
    const send = (body: string, sig: string | null, event = "workflow_job") =>
      c.j("POST", "/api/webhooks/github", body, { "x-github-event": event, ...(sig ? { "x-hub-signature-256": sig } : {}) });
    const sign = (b: string) => `sha256=${hmacSha256Hex("whsec", b)}`;
    expect((await send(payload("queued", []), null)).status).toBe(404);
    c.store.updateSettings({ webhookSecret: "whsec" });
    expect((await send(payload("queued", []), "sha256=bad")).status).toBe(401);
    expect((await send("{}", sign("{}"), "ping")).body).toEqual({ ignored: true });
    expect((await send(payload("completed", ["self-hosted-autoscale"]), sign(payload("completed", ["self-hosted-autoscale"])))).body).toEqual({ ignored: true });
    expect((await send(payload("queued", ["ubuntu-latest"]), sign(payload("queued", ["ubuntu-latest"])))).body).toEqual({ ignored: true });
    expect((await send(JSON.stringify({ action: "queued" }), sign(JSON.stringify({ action: "queued" })))).body).toEqual({ ignored: true });
    const polled: string[] = [];
    c.watcher.tick = async (only) => {
      for (const t of [{ kind: "org", name: "acme" }, { kind: "repo", name: "acme/app" }, { kind: "repo", name: "acme/other" }, { kind: "org", name: "else" }] as any[]) {
        if (only!(t)) polled.push(t.name);
      }
    };
    const good = payload("queued", ["self-hosted-autoscale"]);
    expect((await send(good, sign(good))).body).toEqual({ triggered: true });
    expect(polled).toEqual(["acme", "acme/app"]);
    const noRepo = JSON.stringify({ action: "queued", workflow_job: { labels: ["self-hosted-autoscale"] } });
    expect((await send(noRepo, sign(noRepo))).body).toEqual({ triggered: true });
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
