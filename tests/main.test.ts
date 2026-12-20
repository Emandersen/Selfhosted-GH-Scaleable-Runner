import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildUi, migrateDbFile, startAgent, startApp } from "../src/main.ts";
import { FakeExec, FakeFetch, jsonRes, seedRunnerDist, tempDir, testConfig, until } from "./helpers.ts";

function env(extra: Record<string, string> = {}) {
  const cfg = testConfig();
  seedRunnerDist(cfg);
  return { DATA_DIR: cfg.dataDir, HOST_DATA_DIR: cfg.dataDir, HOST_TMP_DIR: cfg.hostTmpDir, PORT: "0", ...extra };
}

describe("main", () => {
  test("buildUi bundles the browser app and reports build errors", async () => {
    const js = await buildUi();
    expect(js).toContain("/api/auth/state");
    const bad = join(tempDir(), "bad.ts");
    writeFileSync(bad, "import x from './missing-module';\nconsole.log(x)");
    await expect(buildUi(bad)).rejects.toThrow();
  });

  test("startApp boots server, standby pool, admin password; graceful signal exits 0", async () => {
    const exec = new FakeExec();
    const codes: number[] = [];
    const out: string[] = [];
    const app = await startApp({ env: env({ ADMIN_PASSWORD: "supersecret", MIN_STANDBY_RUNNERS: "1" }), exec, fetch: new FakeFetch().fn, exit: (c) => codes.push(c), stdout: (l) => out.push(l) });
    try {
      expect(app.store.hasPassword()).toBe(true);
      expect(await app.store.checkPassword("supersecret")).toBe(true);
      expect(out.some((l) => /^\d{4}-.*Z orchestrator \[ghaar\] web UI listening on :\d+$/.test(l))).toBe(true);
      expect(app.orch.counts().standby).toBe(1);
      expect(app.watcher.running).toBe(true);
      expect(await app.alert({ title: "t", message: "m" })).toEqual([]);
      const res = await fetch(`http://127.0.0.1:${app.server.port}/healthz`);
      expect(await res.json()).toEqual({ ok: true });
      const html = await (await fetch(`http://127.0.0.1:${app.server.port}/`)).text();
      expect(html).toContain("/app.js");
      const p = app.onSignal();
      await p;
      expect(app.orch.runners.size).toBe(0);
      expect(codes).toEqual([0]);
      expect(app.watcher.running).toBe(false);
    } finally {
      app.server.stop(true);
    }
  });

  test("second signal force-kills and exits 1; init errors are logged; signal handlers registered", async () => {
    const exec = new FakeExec();
    const f = new FakeFetch().on("GET", /releases\/latest/, () => jsonRes({}, 500));
    const e = env({ MIN_STANDBY_RUNNERS: "1" });
    // remove the seeded dist so init fails on download
    const { rmSync } = await import("node:fs");
    rmSync(join(e.DATA_DIR, ".cache", "actions-runner"), { recursive: true });
    const codes: number[] = [];
    const before = process.listenerCount("SIGTERM");
    const app = await startApp({ env: e, exec, fetch: f.fn, exit: (c) => codes.push(c), signals: true, stdout: () => {} });
    try {
      expect(process.listenerCount("SIGTERM")).toBe(before + 1);
      expect(app.logs.recent().some((l) => l.line.includes("init failed"))).toBe(true);
      // simulate an active job so graceful shutdown blocks
      await app.orch.manualSpawn(1);
      const r = [...app.orch.runners.values()][0]!;
      r.kind = "active";
      r.target = "o/r";
      r.assignedAt = Date.now();
      void app.onSignal();
      await app.onSignal();
      expect(codes).toEqual([1]);
      expect(app.orch.runners.size).toBe(0);
    } finally {
      process.removeListener("SIGTERM", app.onSignal);
      process.removeListener("SIGINT", app.onSignal);
      app.server.stop(true);
    }
  });

  test("defaults for exec/fetch/exit are wired", async () => {
    const e = env({ DOCKER_BIN: "true", MIN_STANDBY_RUNNERS: "0" });
    const app = await startApp({ env: e, stdout: () => {} });
    try {
      expect(app.cfg.dockerBin).toBe("true");
      expect(app.orch.counts().total).toBe(0);
    } finally {
      app.watcher.stop();
      app.orch.stop();
      app.server.stop(true);
    }
  });
});

describe("legacy rename (#8)", () => {
  test("migrateDbFile moves ghr.sqlite (+WAL/SHM) to ghaar.sqlite once, never over existing data", () => {
    const d = tempDir();
    expect(migrateDbFile(d)).toBe(false); // nothing to migrate
    writeFileSync(join(d, "ghr.sqlite"), "db");
    writeFileSync(join(d, "ghr.sqlite-wal"), "wal");
    expect(migrateDbFile(d)).toBe(true);
    expect(readFileSync(join(d, "ghaar.sqlite"), "utf8")).toBe("db");
    expect(readFileSync(join(d, "ghaar.sqlite-wal"), "utf8")).toBe("wal");
    expect(existsSync(join(d, "ghr.sqlite"))).toBe(false);
    writeFileSync(join(d, "ghr.sqlite"), "old");
    expect(migrateDbFile(d)).toBe(false); // ghaar.sqlite exists: leave both alone
    expect(readFileSync(join(d, "ghaar.sqlite"), "utf8")).toBe("db");
  });
});

describe("upgrade log (#10)", () => {
  test("startApp logs where the pre-migration backup went", async () => {
    const e = env({ MIN_STANDBY_RUNNERS: "0", DOCKER_BIN: "true" });
    const { Database } = await import("bun:sqlite");
    const old = new Database(join(e.DATA_DIR, "ghaar.sqlite"), { create: true });
    old.exec("CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, image TEXT NOT NULL DEFAULT '', entrypoint TEXT NOT NULL DEFAULT '', extra_flags TEXT NOT NULL DEFAULT '', labels TEXT NOT NULL DEFAULT '[]', auto_commit_cache INTEGER NOT NULL DEFAULT 1, min_standby INTEGER NOT NULL DEFAULT 0, max_job_minutes INTEGER NOT NULL DEFAULT 60, is_universal INTEGER NOT NULL DEFAULT 0)");
    old.close();
    const out: string[] = [];
    const app = await startApp({ env: e, exec: new FakeExec(), fetch: new FakeFetch().fn, stdout: (l) => out.push(l) });
    try {
      expect(out.some((l) => l.includes("database migrated; backup at") && l.includes("ghaar.sqlite.bak-"))).toBe(true);
    } finally {
      app.watcher.stop();
      app.orch.stop();
      app.server.stop(true);
    }
  });
});

describe("ghaar agent entry (#15)", () => {
  test("joins a running controller, keeps the node secret, and reconnects with it", async () => {
    const app = await startApp({ env: env(), exec: new FakeExec(), fetch: new FakeFetch().fn, exit: () => {}, stdout: () => {} });
    try {
      const url = `http://127.0.0.1:${app.server.port}`;
      const { joinToken } = app.store.createNode({ name: "box" });
      const agentEnv = env();
      const out: string[] = [];
      const a = await startAgent(["--join", url, "--token", joinToken], { env: agentEnv, exec: new FakeExec(), fetch: new FakeFetch().fn, stdout: (l) => out.push(l) });
      await until(() => app.nodes.status()[0]!.online);
      const secretFile = join(agentEnv.DATA_DIR, "agent-secret");
      await until(() => existsSync(secretFile));
      expect(readFileSync(secretFile, "utf8")).toMatch(/^ghaarnode_/);
      expect((statSync(secretFile).mode & 0o777).toString(8)).toBe("600");
      a.agent.stop();
      await until(() => !app.nodes.status()[0]!.online);
      // second start: the saved secret wins over (now spent) join flags; env works instead of flags
      const b = await startAgent([], { env: { ...agentEnv, GHAAR_JOIN_URL: url, GHAAR_JOIN_TOKEN: joinToken, GHAAR_AGENT_ALLOWED_FLAGS: "--device, --gpus" }, exec: new FakeExec(), fetch: new FakeFetch().fn, stdout: (l) => out.push(l) });
      await until(() => app.nodes.status()[0]!.online);
      expect(out.some((l) => l.includes("connected to") && l.includes("as box"))).toBe(true);
      // b stays connected through the controller's shutdown below
      await expect(startAgent([], { env: env(), exec: new FakeExec(), stdout: () => {} })).rejects.toThrow("usage: ghaar agent --join");
      await app.onSignal();
      await until(() => out.some((l) => l.includes("disconnected")));
      b.agent.stop();
    } finally {
      await app.onSignal();
    }
  });
});
