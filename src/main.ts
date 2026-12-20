import { Metrics } from "./metrics.ts";
import { hostname } from "node:os";
import { detectHostPaths } from "./doctor.ts";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { sendAlert } from "./alerts.ts";
import { loadConfig } from "./config.ts";
import { deriveKey, loadOrCreateSecret } from "./crypto.ts";
import { Store } from "./db.ts";
import { Docker } from "./docker.ts";
import { realExec, type Exec } from "./exec.ts";
import { GitHubApp, Tokens } from "./github-app.ts";
import { GitHub, type FetchFn } from "./github.ts";
import { LogBus } from "./logs.ts";
import { Orchestrator } from "./orchestrator.ts";
import { Maintenance } from "./maintenance.ts";
import { createHandler } from "./server.ts";
import { Watcher } from "./watcher.ts";

export interface AppOptions {
  env: Record<string, string | undefined>;
  exec?: Exec;
  fetch?: FetchFn;
  /** Register SIGINT/SIGTERM handlers (off in tests). */
  signals?: boolean;
  exit?: (code: number) => void;
  /** Mirror of every log line, so `docker logs` shows them (default: console.log). */
  stdout?: (line: string) => void;
  /** Our container id for self-inspection (default: hostname, which docker sets to the short id). */
  containerId?: string;
}

export async function buildUi(entry = join(import.meta.dir, "../ui/app.ts")): Promise<string> {
  const out = await Bun.build({ entrypoints: [entry], minify: true, target: "browser", throw: false });
  if (!out.success) throw new Error(out.logs.map(String).join("\n"));
  return out.outputs[0]!.text();
}

/** Installs from before the GHAAR rename keep their data: ghr.sqlite (+ WAL files) becomes ghaar.sqlite. */
export function migrateDbFile(dataDir: string): boolean {
  const from = join(dataDir, "ghr.sqlite");
  const to = join(dataDir, "ghaar.sqlite");
  if (existsSync(to) || !existsSync(from)) return false;
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(from + suffix)) renameSync(from + suffix, to + suffix);
  return true;
}

export async function startApp(opts: AppOptions) {
  const cfg = loadConfig(opts.env);
  const exec = opts.exec ?? realExec;
  const fetchFn: FetchFn = opts.fetch ?? (globalThis.fetch.bind(globalThis) as FetchFn);
  // Host paths come from our own mounts unless set explicitly, so .env needs no absolute paths.
  const detected = await detectHostPaths(exec, cfg.dockerBin, opts.containerId ?? hostname(), cfg.dataDir);
  if (!opts.env.HOST_DATA_DIR && detected?.hostDataDir) cfg.hostDataDir = detected.hostDataDir;
  if (!opts.env.HOST_TMP_DIR && detected?.hostTmpDir) cfg.hostTmpDir = detected.hostTmpDir;
  const key = deriveKey(loadOrCreateSecret(cfg.dataDir, cfg.secretKey));
  migrateDbFile(cfg.dataDir);
  const store = new Store(join(cfg.dataDir, "ghaar.sqlite"), key, {
    globalMaxRunners: cfg.globalMaxRunners,
    pollInterval: cfg.pollInterval,
    cacheTtlDays: cfg.cacheTtlDays,
    discordWebhook: opts.env.DISCORD_WEBHOOK ?? "",
    ntfyUrl: opts.env.NTFY_URL ?? "",
    webhookSecret: opts.env.WEBHOOK_SECRET ?? "",
    autoAddNewRepos: opts.env.AUTO_ADD_NEW_REPOS === "true",
    publicBadge: opts.env.PUBLIC_BADGE === "true",
    maintenanceWindows: opts.env.MAINTENANCE_WINDOWS ?? "",
    hostedPricePerMinute: opts.env.HOSTED_PRICE_PER_MINUTE || "0.008",
    prepullAt: opts.env.PREPULL_AT ?? "",
    maintenanceLeadMinutes: Number(opts.env.MAINTENANCE_LEAD_MINUTES || 30),
    minStandbyRunners: cfg.minStandbyRunners,
    maxJobMinutes: cfg.maxJobMinutes,
  });
  if (cfg.adminPassword && !store.hasPassword()) await store.setPassword(cfg.adminPassword);

  const logs = new LogBus();
  const metrics = new Metrics();
  const stdout = opts.stdout ?? console.log.bind(console);
  logs.subscribe((l) => stdout(`${new Date(l.ts).toISOString()} ${l.runner} ${l.line}`));
  const docker = new Docker(exec, cfg.dockerBin);
  const gh = new GitHub(fetchFn);
  const app = new GitHubApp(store, gh, fetchFn);
  const tokens = new Tokens(store, app);
  const alert = (a: { title: string; message: string }) => sendAlert(store.getSettings(), fetchFn, a);
  const orch = new Orchestrator({ cfg, store, docker, gh, logs, exec, fetch: fetchFn, alert, tokens, metrics });
  const watcher = new Watcher({ store, gh, orch, logs, alert, tokens });
  const maintenance = new Maintenance({ orch, settings: () => store.getSettings(), logs, alert });

  const handler = createHandler({
    cfg, store, orch, watcher, gh, docker, logs, exec, fetch: fetchFn, tokens, app, detected,
    envSet: new Set(Object.keys(opts.env).filter((k) => opts.env[k])),
    metrics,
    maintenance,
    indexHtml: await Bun.file(join(import.meta.dir, "../ui/index.html")).text(),
    appJs: await buildUi(),
  });
  const server = Bun.serve({ port: cfg.port, hostname: "0.0.0.0", idleTimeout: 60, fetch: handler });
  logs.publish("orchestrator", `[ghaar] web UI listening on :${server.port}`);
  if (store.backupPath) logs.publish("orchestrator", `[ghaar] database migrated; backup at ${store.backupPath}`);
  if (detected) logs.publish("orchestrator", `[ghaar] host paths: data ${cfg.hostDataDir}, tmp ${cfg.hostTmpDir}`);

  await orch.init().catch((e: Error) => logs.publish("orchestrator", `[ghaar] error: init failed: ${e.message}`));
  orch.start();
  watcher.start();
  maintenance.start();

  const exit = opts.exit ?? process.exit.bind(process);
  let signalled = 0;
  const onSignal = async () => {
    signalled++;
    watcher.stop();
    maintenance.stop();
    if (signalled > 1) {
      logs.publish("orchestrator", "[ghaar] second signal: force-killing all runners");
      await orch.shutdown(true);
      return exit(1);
    }
    logs.publish("orchestrator", "[ghaar] shutting down: draining, waiting for active jobs");
    await orch.shutdown(false);
    await server.stop();
    store.close();
    exit(0);
  };
  if (opts.signals) {
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }
  return { cfg, store, orch, watcher, server, logs, alert, app, onSignal };
}

if (import.meta.main) await startApp({ env: process.env, signals: true });
