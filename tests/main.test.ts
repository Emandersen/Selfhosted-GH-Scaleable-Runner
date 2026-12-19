import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildUi, startApp } from "../src/main.ts";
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
      expect(out.some((l) => /^\d{4}-.*Z orchestrator \[ghr\] web UI listening on :\d+$/.test(l))).toBe(true);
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
