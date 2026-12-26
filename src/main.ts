import { Metrics } from "./metrics.ts";
import { hostname } from "node:os";
import { detectHostPaths, reportStorage, type Check } from "./doctor.ts";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import pkg from "../package.json" with { type: "json" };
import { Agent, checkJoinUrl, pinnedConnect, wsConnect, type Connect } from "./agent.ts";
import { LocalHost } from "./host.ts";
import { NodeRegistry, type NodeSocket } from "./nodes.ts";
import { join } from "node:path";
import { sendRouted } from "./alerts.ts";
import { Notifier } from "./notify.ts";
import { loadConfig } from "./config.ts";
import { deriveKey, loadOrCreateSecret } from "./crypto.ts";
import { Store } from "./db.ts";
import { Docker } from "./docker.ts";
import { realExec, type Exec } from "./exec.ts";
import { GitHubApp, Tokens } from "./github-app.ts";
import { GitHub, type FetchFn } from "./github.ts";
import { LogBus } from "./logs.ts";
import { Orchestrator, type OrchestratorDeps } from "./orchestrator.ts";
import { Maintenance } from "./maintenance.ts";
import { createHandler, websocketHandlers } from "./server.ts";
import { DebugSessions, Terminals, type TermSocket } from "./debug.ts";
import { CacheServer } from "./cache-server.ts";
import { SloMonitor, sloSetting } from "./slo.ts";
import { auditPrune, DiskGuard, dockerDiskOps } from "./disk.ts";
import { EgressAudit, EgressLog, egressNotice } from "./egress.ts";
import { scanNotice, scanStaleTargets, WorkflowScanner } from "./workflow-scan.ts";
import { learnedFile, Prewarmer, workflowFiles } from "./prewarm.ts";
import { LagMonitor } from "./lag.ts";
import { WorkerBus, type WorkerLike } from "./worker-bus.ts";
import { VmProvider } from "./proxmox.ts";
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
  /** Agent WebSocket client (tests inject one). */
  connect?: Connect;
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

/** The egress-writer worker (WorkerBus sends it the database dir with "open"). */
export function egressWorker(): WorkerLike {
  return new Worker(new URL("./egress-writer.worker.ts", import.meta.url)) as unknown as WorkerLike;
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
    slackWebhook: opts.env.SLACK_WEBHOOK ?? "",
    queueWaitSlo: opts.env.QUEUE_WAIT_SLO ?? "",
    diskLowPct: Number(opts.env.DISK_LOW_PCT || 15),
    diskHighPct: Number(opts.env.DISK_HIGH_PCT || 25),
    diskCriticalPct: Number(opts.env.DISK_CRITICAL_PCT || 5),
    diskPruneBuildCache: opts.env.DISK_PRUNE_BUILD_CACHE === "true",
    egressAlertNew: opts.env.EGRESS_ALERT_NEW === "true",
    scanAlertNew: opts.env.SCAN_ALERT_NEW === "true",
    rateAlertPct: Number(opts.env.RATE_ALERT_PCT || 10),
    webhookSecret: opts.env.WEBHOOK_SECRET ?? "",
    autoAddNewRepos: opts.env.AUTO_ADD_NEW_REPOS === "true",
    publicBadge: opts.env.PUBLIC_BADGE === "true",
    sizedLabels: opts.env.SIZED_LABELS === "true",
    maintenanceWindows: opts.env.MAINTENANCE_WINDOWS ?? "",
    hostedPricePerMinute: opts.env.HOSTED_PRICE_PER_MINUTE || "0.008",
    prepullAt: opts.env.PREPULL_AT ?? "",
    localCacheUrl: opts.env.LOCAL_CACHE_URL ?? "",
    localCacheMaxGb: Number(opts.env.LOCAL_CACHE_MAX_GB || 10),
    githubRoleMap: opts.env.GITHUB_ROLE_MAP ?? "",
    alertRoutes: opts.env.ALERT_ROUTES ?? "",
    alertQuietHours: opts.env.ALERT_QUIET_HOURS ?? "",
    proxmoxUrl: opts.env.PROXMOX_URL ?? "",
    proxmoxTokenId: opts.env.PROXMOX_TOKEN_ID ?? "",
    proxmoxSecret: opts.env.PROXMOX_SECRET ?? "",
    proxmoxNode: opts.env.PROXMOX_NODE ?? "",
    proxmoxTemplate: Number(opts.env.PROXMOX_TEMPLATE || 0),
    proxmoxMaxVms: Number(opts.env.PROXMOX_MAX_VMS || 0),
    proxmoxIdleMinutes: Number(opts.env.PROXMOX_IDLE_MINUTES || 10),
    proxmoxJoinUrl: opts.env.PROXMOX_JOIN_URL ?? "",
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
  const notifier = new Notifier({ settings: store.getSettings.bind(store), send: sendRouted.bind(null, store, fetchFn) });
  const alert = notifier.notify.bind(notifier);
  const orchDeps: OrchestratorDeps = { cfg, store, docker, gh, logs, exec, fetch: fetchFn, alert, tokens, metrics };
  const orch = new Orchestrator(orchDeps);
  await orch.local.detectGpus();
  const debug = new DebugSessions({ docker, dockerBin: cfg.dockerBin, cleanup: orch.local.cleanup.bind(orch.local), log: logs.publish.bind(logs, "orchestrator") });
  orchDeps.debug = debug;
  // elastic Proxmox VM nodes (#91): off until configured
  const vms = new VmProvider({ settings: store.getSettings.bind(store), fetch: fetchFn, nodes: store, agentImage: cfg.agentImage, agentTlsFingerprint: cfg.agentTlsFingerprint, busy: orch.nodeBusy.bind(orch), log: logs.publish.bind(logs, "orchestrator") });
  orchDeps.onNoRoom = vms.request.bind(vms);
  // Reads for the API here; writes (one batch per poll) in a worker so the disk never stalls the UI (#90).
  const egressLog = new EgressLog(join(cfg.dataDir, "egress", "db"));
  const egressWriter = new WorkerBus({ name: "egress-writer", create: egressWorker, init: { type: "open", payload: join(cfg.dataDir, "egress", "db") }, log: logs.publish.bind(logs, "orchestrator") });
  const egress = new EgressAudit({ dir: join(cfg.dataDir, "egress"), hostDir: join(cfg.hostDataDir, "egress"), log: { recordMany: egressWriter.request.bind(egressWriter, "recordMany") as (e: unknown) => Promise<boolean[]> }, owner: orch.egressOwner.bind(orch), siblingOwner: docker.siblingOwner.bind(docker), onNew: egressNotice.bind(null, { logs, alert, settings: store.getSettings.bind(store) }) });
  orchDeps.egress = egress;
  const cache = new CacheServer({ dir: join(cfg.dataDir, "actions-cache"), settings: store.getSettings.bind(store), scope: orch.cacheScope.bind(orch), log: logs.publish.bind(logs, "orchestrator") });
  const watcher = new Watcher({ store, gh, orch, logs, alert, tokens });
  const nodes = new NodeRegistry({ store, orch, logs, alert, version: pkg.version });
  const maintenance = new Maintenance({ orch, settings: () => store.getSettings(), logs, alert });
  const slo = new SloMonitor({ slo: sloSetting.bind(null, store), waits: metrics.waitSamples.bind(metrics), pools: orch.pools.bind(orch), saturated: orch.saturated.bind(orch), alert });

  const scanner = new WorkflowScanner({ get: gh.request.bind(gh), repos: gh.reposFor.bind(gh), token: tokens.get.bind(tokens), load: store.scanResult.bind(store), save: store.saveScan.bind(store), onNew: scanNotice.bind(null, { logs, alert, settings: store.getSettings.bind(store) }) });
  const prewarm = new Prewarmer({
    files: workflowFiles.bind(null, { get: gh.request.bind(gh), repos: gh.reposFor.bind(gh), token: tokens.get.bind(tokens) }),
    build: orch.buildCacheImage.bind(orch),
    promote: orch.promoteCacheImage.bind(orch),
    cacheValid: orch.cacheValid.bind(orch),
    cacheLabel: orch.cacheLabel.bind(orch),
    cacheLeft: orch.cacheLeft.bind(orch),
    profile: store.getProfile.bind(store),
    targets: store.listTargets.bind(store),
    cacheRef: orch.cacheRef.bind(orch),
    defaultImage: cfg.defaultImage,
    log: logs.publish.bind(logs),
    persist: learnedFile(join(cfg.dataDir, "prewarm-workflows.json")),
  });
  const lag = new LagMonitor({ log: logs.publish.bind(logs, "orchestrator") });
  const storage: { checks: Check[] } = { checks: [] };
  const diskRef: { guard?: DiskGuard } = {};
  const handler = createHandler({
    cfg, store, orch, watcher, gh, docker, logs, exec, fetch: fetchFn, tokens, app, detected,
    envSet: new Set(Object.keys(opts.env).filter((k) => opts.env[k])),
    metrics,
    maintenance,
    nodes,
    debug,
    cache,
    disk: diskRef,
    egress: egressLog,
    scanner,
    prewarm,
    lag,
    storage,
    notifier,
    indexHtml: await Bun.file(join(import.meta.dir, "../ui/index.html")).text(),
    appJs: await buildUi(),
  });
  const server = Bun.serve<NodeSocket["data"] | TermSocket["data"]>({
    port: cfg.port,
    hostname: "0.0.0.0",
    idleTimeout: 60,
    fetch: handler,
    websocket: websocketHandlers(nodes, new Terminals(debug, store.addAudit.bind(store))) as never,
  });
  logs.publish("orchestrator", `[ghaar] web UI listening on :${server.port}`);
  if (store.backupPath) logs.publish("orchestrator", `[ghaar] database migrated; backup at ${store.backupPath}`);
  if (detected) logs.publish("orchestrator", `[ghaar] host paths: data ${cfg.hostDataDir}, tmp ${cfg.hostTmpDir}`);

  await orch.init().catch((e: Error) => logs.publish("orchestrator", `[ghaar] error: init failed: ${e.message}`));
  orch.onWorkflows(prewarm.learn.bind(prewarm));
  void prewarm.warmAll(store.listTargets());
  void reportStorage({ cfg, exec }, storage, logs.publish.bind(logs, "orchestrator"));
  orch.start();
  watcher.start();
  maintenance.start();
  const sloTimer = setInterval(slo.tick.bind(slo), 30_000);
  const disk = new DiskGuard({ paths: [cfg.dataDir, cfg.hostTmpDir], ops: dockerDiskOps(docker), settings: store.getSettings.bind(store), inUse: orch.inUseImages.bind(orch), pause: orch.setDiskPaused.bind(orch), alert, log: logs.publish.bind(logs, "orchestrator"), audit: auditPrune.bind(null, store) });
  diskRef.guard = disk;
  const diskTimer = setInterval(disk.tick.bind(disk), 60_000);
  const egressTimer = setInterval(egress.poll.bind(egress), 3000);
  const scanTimer = setInterval(scanStaleTargets.bind(null, scanner, store), 10 * 60_000);
  nodes.start();
  const debugSweep = setInterval(debug.sweep.bind(debug), 30_000);
  const lagTimer = lag.start();
  const usageTimer = setInterval(orch.sampleUsage.bind(orch), 15_000);
  const refreshTimer = setInterval(prewarm.refresh.bind(prewarm), 3_600_000);
  const vmTimer = setInterval(vms.reapIdle.bind(vms), 60_000);

  const exit = opts.exit ?? process.exit.bind(process);
  let signalled = 0;
  const onSignal = async () => {
    signalled++;
    watcher.stop();
    maintenance.stop();
    nodes.stop();
    clearInterval(debugSweep);
    clearInterval(lagTimer);
    clearInterval(usageTimer);
    clearInterval(refreshTimer);
    clearInterval(vmTimer);
    egressWriter.close();
    clearInterval(sloTimer);
    clearInterval(diskTimer);
    clearInterval(egressTimer);
    clearInterval(scanTimer);
    if (signalled > 1) {
      logs.publish("orchestrator", "[ghaar] second signal: force-killing all runners");
      await debug.releaseAll();
      await orch.shutdown(true);
      return exit(1);
    }
    logs.publish("orchestrator", "[ghaar] shutting down: draining, waiting for active jobs");
    await debug.releaseAll();
    await orch.shutdown(false);
    // Runners are done; close what is left (log streams, agent sockets) instead of waiting on them.
    await server.stop(true);
    store.close();
    exit(0);
  };
  if (opts.signals) {
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }
  return { cfg, store, orch, watcher, server, logs, alert, app, nodes, debug, onSignal };
}

/**
 * `ghaar agent --join <controller url> --token <join token>` (#15). The node secret it receives on join is kept in
 * $DATA_DIR/agent-secret and used from then on (the join token is single-use).
 */
export async function startAgent(argv: string[], opts: AppOptions) {
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const cfg = loadConfig(opts.env);
  const exec = opts.exec ?? realExec;
  const fetchFn: FetchFn = opts.fetch ?? (globalThis.fetch.bind(globalThis) as FetchFn);
  const stdout = opts.stdout ?? console.log.bind(console);
  const url = flag("--join") ?? opts.env.GHAAR_JOIN_URL;
  const secretFile = join(cfg.dataDir, "agent-secret");
  const token = existsSync(secretFile) ? readFileSync(secretFile, "utf8").trim() : (flag("--token") ?? opts.env.GHAAR_JOIN_TOKEN);
  if (!url || !token) throw new Error("usage: ghaar agent --join <controller url> --token <join token> [--tls-fingerprint sha256:…] [--insecure]");
  // The node secret crosses the network: no plain ws:// to a public address unless asked for (#72).
  checkJoinUrl(url, argv.includes("--insecure") || opts.env.GHAAR_AGENT_INSECURE === "true");
  const pin = flag("--tls-fingerprint") ?? opts.env.GHAAR_TLS_FINGERPRINT;
  const detected = await detectHostPaths(exec, cfg.dockerBin, opts.containerId ?? hostname(), cfg.dataDir);
  if (!opts.env.HOST_DATA_DIR && detected?.hostDataDir) cfg.hostDataDir = detected.hostDataDir;
  if (!opts.env.HOST_TMP_DIR && detected?.hostTmpDir) cfg.hostTmpDir = detected.hostTmpDir;
  const say = (prefix: string, line: string) => stdout(prefix + line);
  const host = new LocalHost({ cfg, docker: new Docker(exec, cfg.dockerBin), exec, fetch: fetchFn, log: say.bind(null, ""), error: say.bind(null, "[ghaar-agent] error: ") });
  await host.init();
  await host.detectGpus();
  const agent = new Agent({
    host,
    connect: pin ? pinnedConnect(pin, opts.connect ?? wsConnect) : (opts.connect ?? wsConnect),
    url,
    token,
    version: pkg.version,
    allowedFlags: new Set((opts.env.GHAAR_AGENT_ALLOWED_FLAGS ?? "").split(",").map((f) => f.trim()).filter(Boolean)),
    log: say.bind(null, ""),
    saveSecret: (s) => {
      writeFileSync(secretFile, s, { mode: 0o600 });
      chmodSync(secretFile, 0o600);
    },
  });
  agent.start();
  return { agent, host, cfg };
}

if (import.meta.main) await startApp({ env: process.env, signals: true });
