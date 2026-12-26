import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism, totalmem } from "node:os";
import { CHANNELS, sendAlert, type Alert, type Channel } from "./alerts.ts";
import type { Config } from "./config.ts";
import { randomId, verifyGitHubSignature } from "./crypto.ts";
import { JOB_HISTORY_LIMIT, Store, type ProfileInput, type TargetInput } from "./db.ts";
import pkg from "../package.json" with { type: "json" };
import type { Docker } from "./docker.ts";
import type { Exec } from "./exec.ts";
import { appManifest, type GitHubApp, type Tokens } from "./github-app.ts";
import { runDoctor, type Check, type HostPaths } from "./doctor.ts";
import { parseGitHubJson, type FetchFn, type GitHub } from "./github.ts";
import type { LogBus, LogLine } from "./logs.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { formatBytes } from "./shared.ts";
import { ConfigError, exportConfig, importConfig } from "./config-file.ts";
import type { Maintenance } from "./maintenance.ts";
import type { NodeRegistry, NodeSocket } from "./nodes.ts";
import { badgeState, badgeSvg, Metrics } from "./metrics.ts";
import { summarize, usageCsv } from "./usage.ts";
import { BASELINE_DAYS, RECENT_DAYS, slowdowns, stepDurations, type WebhookStep } from "./steps.ts";
import { SETTINGS } from "./settings-schema.ts";
import { parseSize } from "./shared.ts";
import { cacheToken, type CacheServer } from "./cache-server.ts";
import type { DiskStatus } from "./disk.ts";
import type { WorkflowScanner } from "./workflow-scan.ts";
import { generateAllowlist, type EgressLog } from "./egress.ts";
import { atLeast, GitHubLogin, parseRoleMap, requiredRole, roleFor, sameSecret, type GitHubIdentity, type Role } from "./auth.ts";
import { MAX_DEBUG_MINUTES, type DebugSessions, type TermSocket, type Terminals } from "./debug.ts";
import { AUTOSCALE_LABEL, DEFAULT_PRIORITY_BRANCHES, type ForkPolicy, type ResourceLimits, type Settings, type Target, type TargetKind } from "./types.ts";
import type { Watcher } from "./watcher.ts";
import type { Prewarmer } from "./prewarm.ts";
import type { LagMonitor } from "./lag.ts";
import { parseLog, toJobView, toRunRow, type RunRow } from "./runs.ts";
import { recommend } from "./rightsize.ts";
import type { Notifier } from "./notify.ts";
import { mcpHandle } from "./mcp.ts";

export interface ServerDeps {
  cfg: Config;
  store: Store;
  orch: Orchestrator;
  watcher: Watcher;
  gh: GitHub;
  docker: Docker;
  logs: LogBus;
  exec: Exec;
  tokens: Tokens;
  app: GitHubApp;
  detected: HostPaths | null;
  metrics?: Metrics;
  maintenance?: Maintenance;
  nodes?: NodeRegistry;
  debug?: DebugSessions;
  /** Workflow risk scan (#63). */
  scanner?: WorkflowScanner<Target>;
  /** Egress audit records (#61). */
  egress?: EgressLog;
  /** Builds profile cache images from workflow setup steps (#79). */
  prewarm?: Prewarmer;
  /** Event-loop lag (#76). */
  lag?: LagMonitor;
  /** Storage checks from startup (#84). */
  storage?: { checks: Check[] };
  /** Notification routing, delivery log and mutes (#88). */
  notifier?: Notifier;
  /** Disk-pressure guard (#60), filled in once started. */
  disk?: { guard?: { status(): DiskStatus } };
  /** GitHub OAuth (injectable for tests). */
  githubLogin?: GitHubLogin;
  /** LAN actions/cache server (#21); authenticated by per-runner URL tokens, not sessions. */
  cache?: CacheServer;
  /** Env vars that were set when GHAAR started (to label setting sources). */
  envSet?: Set<string>;
  fetch: FetchFn;
  indexHtml: string;
  appJs: string;
}

/** The subset of Bun's Server the handler uses. */
export interface ServerLike {
  timeout(req: Request, seconds: number): void;
  requestIP?(req: Request): { address: string } | null;
  /** WebSocket upgrade (agents #15, debug terminals #20). */
  upgrade?(req: Request, opts: { data: NodeSocket["data"] | TermSocket["data"] }): boolean;
}

/** One Bun websocket handler set for both socket kinds. */
export function websocketHandlers(nodes: Pick<NodeRegistry, "open" | "message" | "close">, terminals: Pick<Terminals, "open" | "message" | "close">) {
  type Ws = NodeSocket | TermSocket;
  const term = (ws: Ws): ws is TermSocket => (ws.data as TermSocket["data"]).kind === "terminal";
  return {
    open: (ws: Ws) => (term(ws) ? terminals.open(ws) : nodes.open(ws)),
    message: (ws: Ws, m: string | Buffer) => (term(ws) ? terminals.message(ws, String(m)) : nodes.message(ws, String(m))),
    close: (ws: Ws) => (term(ws) ? terminals.close(ws) : nodes.close(ws)),
  };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const COOKIE = "ghaar_session";
const CACHE_DISK_DIRS = ["toolcache", "pkg"];

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of (header ?? "").split(";")) {
    const part = raw.trim();
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Request body for the audit log: secrets replaced, truncated. Non-JSON bodies are dropped. */
export function redact(raw: string): string {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return "";
  }
  const walk = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(walk)
      : x && typeof x === "object"
        ? Object.fromEntries(Object.entries(x).map(([k, val]) => [k, /token|secret|password|pem|key/i.test(k) && val ? "[redacted]" : walk(val)]))
        : x;
  return JSON.stringify(walk(v)).slice(0, 500);
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function sessionCookie(token: string, maxAge: number, secure: boolean): string {
  return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

/** A comma-separated string or array → trimmed, de-duplicated, non-empty entries. */
function list(v: unknown): string[] {
  return [...new Set((Array.isArray(v) ? v : String(v ?? "").split(",")).map((l) => String(l).trim()).filter(Boolean))];
}

/** Caps for label-sized jobs (#53): blank = the machine's size. Accepts form fields or a sizeCaps object. */
function parseSizeCaps(b: Record<string, unknown>): { cpus?: number; memoryGb?: number } {
  const src = (b.sizeCaps && typeof b.sizeCaps === "object" ? b.sizeCaps : {}) as Record<string, unknown>;
  const cpus = intField(b.maxCpu ?? src.cpus, "maxCpu", 1, 0);
  const memoryGb = intField(b.maxMemoryGb ?? src.memoryGb, "maxMemoryGb", 1, 0);
  return { ...(cpus ? { cpus } : {}), ...(memoryGb ? { memoryGb } : {}) };
}

/** A label or node-name list; rejects anything that could smuggle syntax into docker args or HTML. */
function labelList(v: unknown): string[] {
  const l = list(v);
  if (l.some((x) => !/^\w[\w.-]{0,63}$/.test(x))) throw new HttpError(400, "labels may only contain letters, digits, . _ and -");
  return l;
}

function intField(v: unknown, name: string, min: number, fallback?: number): number {
  if ((v === undefined || v === null || v === "") && fallback !== undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new HttpError(400, `${name} must be an integer >= ${min}`);
  return n;
}

/** CPUs and memory visible to this process (the host's, since the orchestrator container is unconstrained). */
export function hostCapacity(): HostCapacity {
  return { cpus: availableParallelism(), memBytes: totalmem() };
}

export interface HostCapacity {
  cpus: number;
  memBytes: number;
}


export { parseSize } from "./shared.ts";

/** Validates resource limits from a form (flat fields) or API (`limits` object) against the host's capacity. */
export function parseLimits(b: Record<string, unknown>, host: HostCapacity): ResourceLimits {
  const src = (b.limits && typeof b.limits === "object" ? b.limits : b) as Record<string, unknown>;
  const str = (k: string) => String(src[k] ?? "").trim();
  const out: ResourceLimits = {};
  const cpus = str("cpus");
  if (cpus) {
    const n = Number(cpus);
    if (!(n > 0)) throw new HttpError(400, "cpus must be a positive number");
    if (n > host.cpus) throw new HttpError(400, `cpus ${cpus} exceeds this host's ${host.cpus} CPUs`);
    out.cpus = cpus;
  }
  for (const k of ["memory", "shmSize"] as const) {
    const v = str(k);
    if (!v) continue;
    const bytes = parseSize(v);
    if (bytes === null || bytes <= 0) throw new HttpError(400, `${k} must look like 512m or 8g`);
    if (k === "memory" && bytes < 6 * 1024 ** 2) throw new HttpError(400, "memory must be at least 6m (docker minimum)");
    if (bytes > host.memBytes) throw new HttpError(400, `${k} ${v} exceeds this host's ${formatBytes(host.memBytes)} of memory`);
    out[k] = v;
  }
  const pids = str("pidsLimit");
  if (pids) out.pidsLimit = intField(pids, "pidsLimit", 1);
  const gpus = str("gpus");
  if (gpus) {
    if (!/^(all|\d+|device=[\w,.:-]+)$/.test(gpus)) throw new HttpError(400, 'gpus must be "all", a count, or device=…');
    out.gpus = gpus;
  }
  return out;
}export function parseProfileInput(b: Record<string, unknown>, host: HostCapacity = hostCapacity()): ProfileInput {
  const name = String(b.name ?? "").trim();
  if (!name) throw new HttpError(400, "name is required");
  const labels = (Array.isArray(b.labels) ? b.labels : String(b.labels ?? "").split(","))
    .map((l) => String(l).trim())
    .filter((l) => l && l !== AUTOSCALE_LABEL);
  return {
    name,
    image: String(b.image ?? "").trim(),
    entrypoint: String(b.entrypoint ?? ""),
    extraFlags: String(b.extraFlags ?? ""),
    labels,
    autoCommitCache: b.autoCommitCache !== false,
    minStandby: intField(b.minStandby, "minStandby", 0, 0),
    maxJobMinutes: intField(b.maxJobMinutes, "maxJobMinutes", 1, 60),
    limits: parseLimits(b, host),
    isolated: b.isolated === true,
    nodeLabels: labelList(b.nodeLabels),
    debugMinutes: Math.min(intField(b.debugMinutes, "debugMinutes", 0, 0), MAX_DEBUG_MINUTES),
    sizeCaps: parseSizeCaps(b),
    egressAudit: b.egressAudit === true,
  };
}

const TARGET_RE = { org: /^[A-Za-z0-9-]+$/, repo: /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/ };

export function createHandler(d: ServerDeps) {
  const { store, orch } = d;
  const metrics = d.metrics ?? new Metrics();

  function parseTargetInput(b: Record<string, unknown>): TargetInput {
    const kind = b.kind as TargetKind;
    if (kind !== "org" && kind !== "repo") throw new HttpError(400, "kind must be org or repo");
    const name = String(b.name ?? "").trim();
    if (!TARGET_RE[kind].test(name)) throw new HttpError(400, kind === "org" ? "invalid org name" : "repo must be owner/repo");
    const profileId = intField(b.profileId, "profileId", 1, store.universalProfile().id);
    if (!store.getProfile(profileId)) throw new HttpError(400, "unknown profile");
    let credentialId: number | null = b.credentialId ? intField(b.credentialId, "credentialId", 1) : null;
    if (typeof b.token === "string" && b.token) {
      const credName = String(b.credentialName || name);
      const existing = store.listCredentials().find((c) => c.name === credName);
      if (existing) {
        store.updateCredentialToken(existing.id, b.token);
        credentialId = existing.id;
      } else {
        credentialId = store.createCredential(credName, b.token).id;
      }
    }
    if (!store.hasCredential(credentialId)) throw new HttpError(400, "a PAT or saved credential is required");
    const forkPolicy = (b.forkPolicy ?? "block") as ForkPolicy;
    if (!["block", "allow", "profile"].includes(forkPolicy)) throw new HttpError(400, "forkPolicy must be block, allow or profile");
    let forkProfileId: number | null = null;
    if (forkPolicy === "profile") {
      forkProfileId = intField(b.forkProfileId, "forkProfileId", 1);
      if (!store.getProfile(forkProfileId)) throw new HttpError(400, "unknown fork profile");
    }
    const labelAliases = list(b.labelAliases);
    if (labelAliases.some((l) => !/^[\w.-]+$/.test(l))) throw new HttpError(400, "labels may only contain letters, digits, . _ and -");
    const priorityBranches = b.priorityBranches === undefined ? DEFAULT_PRIORITY_BRANCHES : list(b.priorityBranches);
    if (priorityBranches.some((p) => !/^[\w./*-]+$/.test(p))) throw new HttpError(400, "branch patterns may only contain letters, digits, . _ / - and *");
    // Not clamped to GLOBAL_MAX_RUNNERS: remote nodes add capacity, and dispatch enforces real per-node limits (#73).
    const maxConcurrency = intField(b.maxConcurrency, "maxConcurrency", 1, 2);
    if (maxConcurrency > 1000) throw new HttpError(400, "maxConcurrency must be at most 1000");
    return {
      kind,
      name,
      profileId,
      credentialId,
      maxConcurrency,
      minWarm: intField(b.minWarm, "minWarm", 0, 0),
      enabled: b.enabled !== false,
      forkPolicy,
      forkProfileId,
      labelAliases,
      acceptUnlabelled: b.acceptUnlabelled === true,
      priorityBranches,
      dailyMinutes: intField(b.dailyMinutes, "dailyMinutes", 0, 0),
      preferNodes: labelList(b.preferNodes),
      avoidNodes: labelList(b.avoidNodes),
    };
  }

  async function nodesApi(req: Request, url: URL): Promise<Response> {
    const nodes = d.nodes;
    if (!nodes) throw new HttpError(404, "remote nodes are not enabled");
    const path = url.pathname;
    const method = req.method;
    const origin = `${req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "")}://${req.headers.get("x-forwarded-host") ?? url.host}`;
    const joinCommand = (token: string) =>
      [
        "docker run -d --name ghaar_agent --restart unless-stopped",
        "-v /var/run/docker.sock:/var/run/docker.sock",
        "-v /srv/ghaar-agent:/data -e HOST_DATA_DIR=/srv/ghaar-agent",
        "-v /tmp/ghaar:/tmp/ghaar -e HOST_TMP_DIR=/tmp/ghaar",
        `${d.cfg.agentImage} ghaar agent --join ${origin} --token ${token}${d.cfg.agentTlsFingerprint ? ` --tls-fingerprint ${d.cfg.agentTlsFingerprint}` : ""}`,
      ].join(" \\\n  ");
    const parse = (b: Record<string, unknown>) => {
      const labels = list(b.labels);
      if (labels.some((l) => !/^[\w.-]+$/.test(l))) throw new HttpError(400, "labels may only contain letters, digits, . _ and -");
      const maxRunners = intField(b.maxRunners, "maxRunners", 1, 2);
      return { labels, maxRunners, enabled: b.enabled !== false, standby: parseStandby(b.standby, maxRunners), gpuLabels: b.gpuLabels !== false };
    };
    /** `{profile: n}` or "universal=1, cuda=2": known profiles only, whole numbers, within the node's slots (#17). */
    const parseStandby = (v: unknown, maxRunners: number): Record<string, number> => {
      const pairs: [string, unknown][] =
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.entries(v)
          : list(v).map((x) => {
              const [k, n] = x.split("=").map((s) => s.trim());
              return [k!, n ?? ""];
            });
      const names = new Set(store.listProfiles().map((p) => p.name));
      const out: [string, number][] = [];
      for (const [name, n] of pairs) {
        if (!names.has(name)) throw new HttpError(400, `standby: unknown profile "${name.slice(0, 40)}"`);
        if (n === "" || n === null || typeof n === "boolean") throw new HttpError(400, `standby for ${name} must be an integer >= 0`);
        const count = intField(n, `standby for ${name}`, 0);
        if (count) out.push([name, count]);
      }
      if (out.reduce((s, [, n]) => s + n, 0) > maxRunners) throw new HttpError(400, "standby exceeds the node's max runners");
      return Object.fromEntries(out);
    };
    if (path === "/api/nodes" && method === "GET") {
      const local = orch.hostById("local")!;
      const runners = orch.status().runners;
      return json({
        local: { max: local.max, labels: local.labels, runners: runners.filter((r) => r.node === "local").length, coldStartSec: orch.coldStartSec("local") },
        // effective labels: configured + automatic (arch, GPUs, #72)
        nodes: nodes.status().map((n) => ({ ...n, coldStartSec: orch.coldStartSec(n.name), effectiveLabels: orch.hostById(n.name)?.labels ?? n.labels })),
      });
    }
    if (path === "/api/nodes" && method === "POST") {
      const b = await body<Record<string, unknown>>(req);
      try {
        const { labels, maxRunners } = parse(b);
        const { node, joinToken } = store.createNode({ name: String(b.name ?? "").trim(), labels, maxRunners });
        return json({ ...node, joinToken, joinCommand: joinCommand(joinToken) }, 201);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        const msg = (e as Error).message;
        throw new HttpError(msg.includes("UNIQUE") ? 409 : 400, msg.includes("UNIQUE") ? "a node with that name exists" : msg);
      }
    }
    const m = /^\/api\/nodes\/(\d+)(\/rejoin)?$/.exec(path);
    if (!m) throw new HttpError(404, "not found");
    const id = Number(m[1]);
    if (m[2] && method === "POST") {
      const joinToken = store.rejoinNode(id);
      if (!joinToken) throw new HttpError(404, "node not found");
      nodes.kick(id);
      return json({ joinToken, joinCommand: joinCommand(joinToken) });
    }
    if (!m[2] && method === "PUT") {
      const n = store.updateNode(id, parse(await body<Record<string, unknown>>(req)));
      if (!n) throw new HttpError(404, "node not found");
      nodes.refresh(id);
      return json(n);
    }
    if (!m[2] && method === "DELETE") {
      if (!store.deleteNode(id)) throw new HttpError(404, "node not found");
      nodes.refresh(id);
      return json({ ok: true });
    }
    throw new HttpError(404, "not found");
  }

  /** "Verify setup": a ready-to-paste workflow for the target and how far its first job has got. */
  function verifyState(t: Target, since: number) {
    const profile = store.getProfile(t.profileId);
    const labels = [...new Set([AUTOSCALE_LABEL, ...(profile?.labels ?? []), ...t.labelAliases])];
    const yaml = [
      "name: GHAAR check",
      "on:",
      "  workflow_dispatch:",
      "jobs:",
      "  check:",
      `    runs-on: [${labels.join(", ")}]`,
      "    steps:",
      '      - run: echo "Hello from $RUNNER_NAME"',
      "",
    ].join("\n");
    const runner = orch.status().runners.find((r) => r.kind === "active" && r.target === t.name);
    const job = store.listJobs(50).find((j) => j.target === t.name && j.finishedAt >= since);
    const state = job ? (job.status === "succeeded" ? "succeeded" : "failed") : runner ? (runner.jobName ? "running" : "assigned") : "waiting";
    return { yaml, state, runner: runner?.name ?? null, job: job ? { id: job.id, status: job.status, jobName: job.jobName } : null };
  }  /** Every setting with its current value and where that value comes from (secrets that are env-only are masked). */
  function settingsView() {
    const s = store.getSettings() as unknown as Record<string, unknown>;
    const cfg = d.cfg as unknown as Record<string, unknown>;
    return SETTINGS.filter((def) => !def.internal).map((def) => {
      const fromEnv = !!d.envSet?.has(def.env);
      if (def.editable) {
        const value = def.type === "secret" ? (s[def.key] ? "(set)" : "") : s[def.key];
        return { ...def, value, source: store.getRaw(def.key) !== null ? "ui" : fromEnv ? "env" : "default" };
      }
      const detected = (d.detected as Record<string, string | undefined> | null)?.[def.key];
      const source = fromEnv ? "env" : detected && detected === cfg[def.key] ? "detected" : "default";
      const value = def.type === "secret" ? (cfg[def.key] ? "(set)" : "") : cfg[def.key];
      return { ...def, value, source };
    });
  }  /** Log stream; `once` replays the recent buffer and closes (for `ghaar logs` without -f). */
  function sse(req: Request, server: ServerLike, runner: string | null, once = false): Response {
    server.timeout(req, 0);
    const enc = new TextEncoder();
    let unsubscribe: (() => void) | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const send = (l: LogLine) => {
          if (!runner || l.runner === runner) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(l)}\n\n`));
        };
        ctrl.enqueue(enc.encode(": connected\n\n"));
        for (const l of d.logs.recent()) send(l);
        if (once) return ctrl.close();
        unsubscribe = d.logs.subscribe(send);
        ping = setInterval(() => ctrl.enqueue(enc.encode(": ping\n\n")), 15_000);
      },
      cancel() {
        unsubscribe?.();
        clearInterval(ping);
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" } });
  }

  async function diskUsage(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const dir of CACHE_DISK_DIRS) {
      const p = join(d.cfg.dataDir, ".cache", dir);
      const r = await d.exec.run(["du", "-sb", p]);
      out[dir] = r.code === 0 ? Number.parseInt(r.stdout, 10) || 0 : 0;
    }
    return out;
  }

  async function webhook(req: Request): Promise<Response> {
    const raw = await req.text();
    // Each GitHub App signs with its own secret (#75); WEBHOOK_SECRET covers apps from older versions.
    const secrets = [store.getSettings().webhookSecret, ...d.app.configs().map((a) => a.webhookSecret ?? "")].filter(Boolean);
    if (!secrets.length) throw new HttpError(404, "webhooks are not configured");
    const sig = req.headers.get("x-hub-signature-256");
    if (!secrets.some((s) => verifyGitHubSignature(s, raw, sig))) throw new HttpError(401, "bad signature");
    d.watcher.webhookReceived();
    metrics.webhookDeliveries++;
    const event = req.headers.get("x-github-event");
    if (event === "ping") return json({ ok: true });
    if (event === "installation" || event === "installation_repositories") {
      // Repo access changed on GitHub: mirror it into targets right away.
      void d.app
        .sync()
        .then(() => orch.reconcile())
        .catch((e: Error) => d.logs.publish("orchestrator", `[ghaar] error: GitHub App sync after ${event} failed: ${e.message}`));
      return json({ syncing: true });
    }
    if (event !== "workflow_job") return json({ ignored: true });
    const ev = parseGitHubJson(raw) as {
      action: string;
      workflow_job?: {
        id: number;
        run_id: number;
        name: string;
        labels: string[];
        created_at?: string;
        head_branch?: string | null;
        head_sha?: string;
        workflow_name?: string;
        run_attempt?: number;
        conclusion?: string | null;
        steps?: WebhookStep[];
      };
      repository?: { full_name: string };
    };
    const wj = ev.workflow_job;
    if (ev.action === "completed" && wj?.head_sha && wj.conclusion && ev.repository) {
      const o = { repo: ev.repository.full_name, workflow: wj.workflow_name ?? "", job: wj.name, sha: wj.head_sha, attempt: wj.run_attempt ?? 1, conclusion: wj.conclusion };
      const flaky = store.recordOutcome(o);
      store.recordSteps(o, stepDurations(wj.steps));
      if (flaky) d.logs.publish("orchestrator", `[ghaar] flaky: ${o.repo} › ${o.workflow} › ${o.job} failed and passed on ${o.sha.slice(0, 7)}`);
      return json({ recorded: true, flaky });
    }
    if (ev.action !== "queued" || !wj || !ev.repository) return json({ ignored: true });
    const job = { id: wj.id, runId: wj.run_id, name: wj.name, repo: ev.repository.full_name, labels: wj.labels, ...(wj.head_branch ? { branch: wj.head_branch } : {}), ...(wj.created_at ? { createdAt: Date.parse(wj.created_at) } : {}) };
    // Respond right away (GitHub times out after 10s); dispatch continues in the background.
    return json({ dispatching: d.watcher.jobQueued(job) !== null });
  }

  /**
   * Who is calling and with which role: "admin" (password session, break-glass), "github:<login>" (GitHub sign-in,
   * #24, role from GITHUB_ROLE_MAP at sign-in), "token:<name>" (API token, #48; admin), or null.
   */
  function caller(req: Request): { actor: string; role: Role } | null {
    const s = store.session(parseCookies(req.headers.get("cookie"))[COOKIE]);
    if (s) return { actor: s.login === "admin" ? "admin" : `github:${s.login}`, role: s.role };
    const name = store.apiTokenName(/^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1]);
    return name === null ? null : { actor: `token:${name}`, role: "admin" };
  }

  const githubLogin = d.githubLogin ?? new GitHubLogin(d.fetch);
  const OAUTH_COOKIE = "ghaar_oauth";
  const origin = (req: Request, url: URL) => `${req.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1)}://${req.headers.get("x-forwarded-host") ?? url.host}`;

  /** Sign in with GitHub (#24): a one-time state in a short-lived cookie, then GitHub's consent screen. */
  function githubLoginStart(req: Request, url: URL, secure: boolean): Response {
    const cfg = d.app.oauthConfig();
    if (!cfg?.clientSecret || !store.getSettings().githubRoleMap) throw new HttpError(404, "Sign in with GitHub is not set up");
    const state = randomId(16);
    const cookie = `${OAUTH_COOKIE}=${state}; HttpOnly; SameSite=Lax; Path=/api/auth/github; Max-Age=600${secure ? "; Secure" : ""}`;
    return redirect(githubLogin.authorizeUrl(cfg.clientId, state, `${origin(req, url)}/api/auth/github/callback`), [cookie]);
  }

  async function githubLoginCallback(req: Request, server: ServerLike, url: URL, secure: boolean): Promise<Response> {
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]!.trim() ?? server.requestIP?.(req)?.address ?? "";
    const clear = `${OAUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth/github; Max-Age=0${secure ? "; Secure" : ""}`;
    const fail = (why: string, hash: string) => {
      store.addAudit({ actor: "github", action: "github sign-in", status: 403, ip, detail: why.slice(0, 200) });
      return redirect(`/#login:${hash}`, [clear]);
    };
    const state = url.searchParams.get("state") ?? "";
    const expected = parseCookies(req.headers.get("cookie"))[OAUTH_COOKIE] ?? "";
    // CSRF / login fixation: the state must be the one this browser was given.
    if (!state || !expected || !sameSecret(state, expected)) return fail("state mismatch", "error");
    const cfg = d.app.oauthConfig();
    const code = url.searchParams.get("code") ?? "";
    if (!cfg?.clientSecret || !/^[A-Za-z0-9_-]{1,100}$/.test(code)) return fail("not set up or no code", "error");
    let id: GitHubIdentity;
    try {
      id = await githubLogin.identify(code, cfg.clientId, cfg.clientSecret, `${origin(req, url)}/api/auth/github/callback`);
    } catch (e) {
      return fail((e as Error).message, "error");
    }
    const role = roleFor(id.login, id.orgs, id.teams, parseRoleMap(store.getSettings().githubRoleMap));
    if (!role) return fail(`${id.login}: no role in GITHUB_ROLE_MAP`, "denied");
    store.addAudit({ actor: `github:${id.login}`, action: "github sign-in", status: 200, ip, detail: `role ${role}` });
    return redirect("/", [sessionCookie(store.createSession(id.login, role), 604800, secure), clear]);
  }

  function profileTargets(profileId: number): Target[] {
    return store.listTargets().filter((t) => t.enabled && t.profileId === profileId);
  }

  async function api(req: Request, server: ServerLike, url: URL, who: { actor: string; role: Role } | null): Promise<Response> {
    const actor = who?.actor ?? null;
    const path = url.pathname;
    const method = req.method;
    const secure = url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
    const token = parseCookies(req.headers.get("cookie"))[COOKIE];
    const authed = actor !== null;
    /** The GitHub App an endpoint acts on: ?app=<id>, or the first one (#75). */
    const appParam = () => {
      const id = url.searchParams.get("app");
      return id ? d.app.byId(Number(id)) : d.app.config();
    };

    // ---- public ----
    if (path === "/api/auth/state") {
      const app = d.app.oauthConfig();
      return json({ setupRequired: !store.hasPassword(), authenticated: authed, user: who ? { name: who.actor, role: who.role } : null, githubLogin: !!(app?.clientSecret && store.getSettings().githubRoleMap) });
    }
    if (path === "/api/auth/github" && method === "GET") return githubLoginStart(req, url, secure);
    if (path === "/api/auth/github/callback" && method === "GET") return githubLoginCallback(req, server, url, secure);
    if (path === "/api/auth/setup" && method === "POST") {
      if (store.hasPassword()) throw new HttpError(409, "already configured");
      const { password } = await body<{ password: string }>(req);
      try {
        await store.setPassword(String(password ?? ""));
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(store.createSession(), 604800, secure) });
    }
    if (path === "/api/auth/login" && method === "POST") {
      const { password } = await body<{ password: string }>(req);
      if (!(await store.checkPassword(String(password ?? "")))) throw new HttpError(401, "invalid password");
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(store.createSession(), 604800, secure) });
    }
    if (path === "/api/webhooks/github" && method === "POST") return webhook(req);

    if (!authed) throw new HttpError(401, "authentication required");
    const need = requiredRole(method, path);
    if (!atLeast(who!.role, need)) throw new HttpError(403, `this needs the ${need} role (you are ${who!.role})`);
    // CSRF: plain HTML forms can't send these types cross-site without a CORS preflight.
    const type = req.headers.get("content-type") ?? "";
    if (method !== "GET" && !type.includes("application/json") && !(path === "/api/config/import" && type.includes("application/yaml"))) {
      throw new HttpError(415, "mutating requests must be JSON");
    }

    // ---- API tokens: managed from a browser session only ----
    if (path.startsWith("/api/tokens") && actor!.startsWith("token:")) throw new HttpError(403, "API tokens can only be managed from the web UI");
    if (path === "/api/tokens" && method === "GET") return json(store.listApiTokens());
    if (path === "/api/tokens" && method === "POST") {
      const { name } = await body<{ name?: string }>(req);
      try {
        const { token: secret, info } = store.createApiToken(String(name ?? "").trim());
        return json({ ...info, token: secret }, 201);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    const tm = /^\/api\/tokens\/(\d+)$/.exec(path);
    if (tm && method === "DELETE") {
      if (!store.deleteApiToken(Number(tm[1]))) throw new HttpError(404, "token not found");
      return json({ ok: true });
    }

    if (path === "/api/auth/logout" && method === "POST") {
      store.deleteSession(token!);
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0, secure) });
    }
    if (path === "/api/status" && method === "GET") {
      return json({
        ...orch.status(),
        watcher: d.watcher.status(),
        versions: { ghaar: pkg.version, runner: orch.runnerVersion(), schema: Store.schemaVersion },
        queueWait: metrics.recentWaits(),
        maintenance: d.maintenance?.status() ?? null,
        prewarm: Object.fromEntries(d.prewarm?.states ?? []),
        eventLoop: d.lag?.status() ?? null,
        storage: (d.storage?.checks ?? []).filter((c) => c.status !== "ok"),
        debug: d.debug?.list() ?? [],
        disk: d.disk?.guard?.status() ?? null,
      });
    }
    if (path === "/api/logs/stream" && method === "GET") return sse(req, server, url.searchParams.get("runner"), url.searchParams.get("once") === "1");

    // ---- actions ----
    if (path === "/api/actions/drain" && method === "POST") {
      await orch.drain();
      return json({ ok: true });
    }
    if (path === "/api/actions/resume" && method === "POST") {
      orch.resume();
      return json({ ok: true });
    }
    if (path === "/api/actions/prepull" && method === "POST") {
      // Long for big images: answer now, report through the log.
      void orch.prepull();
      return json({ pulling: true });
    }
    if (path === "/api/actions/kill-all" && method === "POST") {
      await orch.killAll();
      return json({ ok: true });
    }
    if (path === "/api/actions/spawn" && method === "POST") {
      const b = await body<{ profileId?: number }>(req);
      try {
        const r = await orch.manualSpawn(b.profileId ?? store.universalProfile().id);
        return json({ ok: true, name: r.name });
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
    }

    // ---- profiles ----
    if (path === "/api/profiles" && method === "GET") return json(store.listProfiles());
    if (path === "/api/profiles" && method === "POST") {
      const p = store.createProfile(parseProfileInput(await body(req)));
      void orch.reconcile();
      return json(p, 201);
    }
    const pw = /^\/api\/profiles\/(\d+)\/prewarm$/.exec(path);
    if (pw && method === "POST") {
      if (!d.prewarm) throw new HttpError(404, "pre-warming is not available");
      if (!store.getProfile(Number(pw[1]))) throw new HttpError(404, "profile not found");
      void d.prewarm.warm(Number(pw[1]), profileTargets(Number(pw[1])), true);
      return json({ ok: true }, 202);
    }
    let m = /^\/api\/profiles\/(\d+)$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      if (method === "PUT") {
        const p = store.updateProfile(id, parseProfileInput(await body(req)));
        if (!p) throw new HttpError(404, "profile not found");
        orch.resumeProfile(id); // saving is how a crash-looping profile gets fixed
        void d.prewarm?.warm(id, profileTargets(id)); // e.g. AUTO_COMMIT_CACHE just turned on
        return json(p);
      }
      if (method === "DELETE") {
        try {
          store.deleteProfile(id);
        } catch (e) {
          throw new HttpError(409, (e as Error).message);
        }
        return json({ ok: true });
      }
    }

    // ---- credentials ----
    if (path === "/api/credentials" && method === "GET") return json(store.listCredentials());
    if (path === "/api/credentials" && method === "POST") {
      const b = await body<{ name?: string; token?: string }>(req);
      try {
        return json(store.createCredential(String(b.name ?? "").trim(), String(b.token ?? "").trim()), 201);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    m = /^\/api\/credentials\/(\d+)$/.exec(path);
    if (m && method === "DELETE") {
      try {
        store.deleteCredential(Number(m[1]));
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
      return json({ ok: true });
    }

    // ---- targets ----
    if (path === "/api/targets" && method === "GET") {
      const errors = d.watcher.status().targetErrors;
      const now = Date.now();
      return json(store.listTargets().map((t) => ({ ...t, error: errors[t.id] ?? null, active: orch.activeForTarget(t.id), usedMinutesToday: Math.round(store.usageSeconds(t.name, now) / 60), scan: store.scanResult(t.id) })));
    }
    if (path === "/api/targets" && method === "POST") {
      const t = store.createTarget(parseTargetInput(await body(req)));
      void orch.reconcile();
      // risk scan in the background: it never blocks or fails the add (#63)
      d.scanner?.scan(t).catch((e: Error) => d.logs.publish("orchestrator", `[ghaar] workflow scan of ${t.name} failed: ${e.message}`));
      void d.prewarm?.warm(t.profileId, profileTargets(t.profileId)); // cache the setup steps before the first job (#79)
      return json(t, 201);
    }
    const scanM = /^\/api\/targets\/(\d+)\/scan$/.exec(path);
    if (scanM) {
      const t = store.getTarget(Number(scanM[1]));
      if (!t) throw new HttpError(404, "target not found");
      if (method === "POST") return json(await d.scanner!.scan(t));
      return json(store.scanResult(t.id));
    }
    if (path === "/api/targets/test-token" && method === "POST") {
      const b = await body<{ kind: TargetKind; name: string; token?: string; credentialId?: number }>(req);
      const credId = b.token ? null : (b.credentialId ?? null);
      const tok = b.token || (await d.tokens.get(credId).catch(() => null));
      if (!tok) throw new HttpError(400, "provide a token or credentialId");
      return json(await d.gh.testToken(b.kind, String(b.name ?? ""), tok, d.tokens.isApp(credId)));
    }
    m = /^\/api\/targets\/(\d+)\/verify$/.exec(path);
    if (m && method === "GET") {
      const t = store.listTargets().find((x) => x.id === Number(m![1]));
      if (!t) throw new HttpError(404, "target not found");
      return json(verifyState(t, Number(url.searchParams.get("since")) || 0));
    }
    m = /^\/api\/targets\/(\d+)$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      if (method === "PUT") {
        const t = store.updateTarget(id, parseTargetInput(await body(req)));
        if (!t) throw new HttpError(404, "target not found");
        void orch.reconcile();
        return json(t);
      }
      if (method === "DELETE") {
        store.deleteTarget(id);
        return json({ ok: true });
      }
    }

    // ---- jobs ----
    if (path === "/api/egress" && method === "GET") {
      const repo = url.searchParams.get("repo") || undefined;
      const domains = d.egress?.domains(repo) ?? [];
      return json({ domains, allowlist: generateAllowlist(domains.map((x) => x.domain)) });
    }
    if (path === "/api/debug" && method === "GET") return json(d.debug?.list() ?? []);
    const dbg = /^\/api\/debug\/([a-f0-9]+)\/release$/.exec(path);
    if (dbg && method === "POST") {
      if (!(await d.debug?.release(dbg[1]!))) throw new HttpError(404, "no such debug session");
      return json({ ok: true });
    }
    // ---- Actions run viewer (#82): only repos a target serves ----
    if (path === "/api/runs" && method === "GET") {
      const limit = intField(url.searchParams.get("limit"), "limit", 1, 30);
      const rows: RunRow[] = [];
      for (const t of store.listTargets().filter((x) => x.enabled)) {
        const token = await d.tokens.get(t.credentialId).catch(() => null);
        if (!token) continue;
        const repos = t.kind === "repo" ? [t.name] : (await d.gh.reposFor(t, token).catch(() => [] as string[])).slice(0, 10);
        for (const repo of repos) {
          const r = await d.gh.request<{ workflow_runs: Record<string, unknown>[] }>(token, `/repos/${repo}/actions/runs?per_page=${limit}`).catch(() => ({ workflow_runs: [] }));
          rows.push(...r.workflow_runs.map((x) => toRunRow(repo, x)));
        }
      }
      return json(rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit));
    }
    const runM = /^\/api\/runs\/([\w.-]+\/[\w.-]+)\/(\d+)$/.exec(path);
    const logM = /^\/api\/runs\/([\w.-]+\/[\w.-]+)\/jobs\/(\d+)\/log$/.exec(path);
    if ((runM || logM) && method === "GET") {
      const repo = (runM ?? logM)![1]!;
      const t = store.listTargets().find((x) => x.name === repo || (x.kind === "org" && x.name === repo.split("/")[0]));
      const token = t ? await d.tokens.get(t.credentialId) : null;
      if (!token) throw new HttpError(404, "no target serves this repository");
      try {
        if (logM) return json(parseLog(await d.gh.jobLog(token, repo, Number(logM[2]))));
        const [run, jobs] = await Promise.all([
          d.gh.request<Record<string, unknown>>(token, `/repos/${repo}/actions/runs/${runM![2]}`),
          d.gh.request<{ jobs: Record<string, unknown>[] }>(token, `/repos/${repo}/actions/runs/${runM![2]}/jobs?per_page=100`),
        ]);
        return json({ run: toRunRow(repo, run), jobs: jobs.jobs.map(toJobView) });
      } catch (e) {
        throw new HttpError(502, (e as Error).message);
      }
    }
    if (path === "/api/mcp" && method === "POST") return mcp(req, server);
    if (path === "/api/alerts/log" && method === "GET") {
      return json({ log: d.notifier?.log ?? [], mutes: Object.fromEntries([...(d.notifier?.mutes ?? [])].filter(([, until]) => until > Date.now())) });
    }
    if (path === "/api/alerts/mute" && method === "POST") {
      if (!d.notifier) throw new HttpError(404, "notifications are not available");
      const b = await body<{ kind?: string; minutes?: number }>(req);
      if (!b.kind) throw new HttpError(400, "kind is required");
      d.notifier.mute(String(b.kind), Math.min(7 * 24 * 60, intField(b.minutes, "minutes", 1, 60)));
      return json({ ok: true });
    }
    if (path === "/api/recommendations" && method === "GET") {
      const profiles = store.listProfiles();
      return json(recommend(store.jobGroups().map((g) => ({ ...g, limits: profiles.find((p) => p.name === g.profile)?.limits ?? {}, runs: store.jobHistory(g.target, g.job, 30) }))));
    }
    if (path === "/api/jobs" && method === "GET") return json(store.listJobs(intField(url.searchParams.get("limit"), "limit", 1, 100)));
    m = /^\/api\/jobs\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const job = store.getJob(Number(m[1]));
      if (!job) throw new HttpError(404, "job not found");
      return json(job);
    }

    if ((path === "/api/usage" || path === "/api/usage.csv") && method === "GET") {
      const days = intField(url.searchParams.get("days"), "days", 1, 30);
      // "Last N days" includes today.
      const rows = store.listUsage(Date.now() - (days - 1) * 86_400_000);
      const price = Number(store.getSettings().hostedPricePerMinute);
      if (path === "/api/usage") return json(summarize(rows, price, days));
      return new Response(usageCsv(rows, price), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="ghaar-usage-${days}d.csv"` } });
    }
    if (path === "/api/config/export" && method === "GET") {
      const doc = exportConfig(store);
      if (url.searchParams.get("format") === "json") return json(doc);
      const yaml = `# GHAAR config (${new Date().toISOString()}). Secrets are not included; credentials are referenced by name.\n${Bun.YAML.stringify(doc, null, 2)}`;
      return new Response(yaml, { headers: { "Content-Type": "application/yaml; charset=utf-8", "Content-Disposition": 'attachment; filename="ghaar-config.yaml"' } });
    }
    if (path === "/api/config/import" && method === "POST") {
      const dryRun = url.searchParams.get("dryRun") === "1";
      let doc: unknown;
      try {
        doc = Bun.YAML.parse(await req.text());
      } catch (e) {
        throw new HttpError(400, `not valid YAML/JSON: ${(e as Error).message}`);
      }
      // Settings first: a new globalMaxRunners in the same file bounds its targets.
      try {
        const changes = importConfig(store, doc, { profile: (b) => parseProfileInput(b), target: (b) => parseTargetInput(b) }, dryRun);
        if (!dryRun && changes.length) void orch.reconcile();
        return json({ dryRun, changes });
      } catch (e) {
        if (e instanceof ConfigError) throw new HttpError(400, e.message);
        throw e;
      }
    }
    if (path === "/api/slow-steps" && method === "GET") {
      const now = Date.now();
      return json(slowdowns(store.listStepTimings(now - (RECENT_DAYS + BASELINE_DAYS) * 86_400_000), now));
    }
    // ---- remote nodes (#15) ----
    if (path.startsWith("/api/nodes")) return nodesApi(req, url);
    if (path === "/api/flaky" && method === "GET") return json(store.listFlaky());
    if (path === "/api/audit" && method === "GET") return json(store.listAudit(intField(url.searchParams.get("limit"), "limit", 1, 200)));
    if (path === "/api/doctor" && method === "GET") {
      return json(await runDoctor({ cfg: d.cfg, exec: d.exec, fetch: d.fetch, detected: d.detected }));
    }

    // ---- first-run setup wizard ----
    if (path === "/api/setup" && method === "GET") {
      return json({
        github: d.app.config() !== null || store.listCredentials().length > 0,
        targets: store.listTargets().length,
        verified: store.listJobs(500).some((j) => j.status === "succeeded"),
        dismissed: store.getRaw("setupDismissed") === "true",
      });
    }
    if (path === "/api/setup/dismiss" && method === "POST") {
      store.setRaw("setupDismissed", "true");
      return json({ ok: true });
    }

    // ---- GitHub App (manifest flow: create → install → targets synced) ----
    if (path === "/api/github-app" && method === "GET") {
      const cfg = d.app.config();
      const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1);
      const host = req.headers.get("x-forwarded-host") ?? url.host;
      const base = { suggestedBaseUrl: `${proto}://${host}` };
      if (!cfg) return json({ ...base, configured: false });
      // Every connected app (#75); the top-level fields describe the first one, as before.
      const apps = await Promise.all(
        d.app.configs().map(async (a) => {
          const row = { id: a.id, slug: a.slug, owner: a.owner?.login ?? null, htmlUrl: a.htmlUrl, installUrl: d.app.installUrl(a), settingsUrl: d.app.settingsUrl(a) };
          try {
            return { ...row, installations: await d.app.listInstallations(a), error: null };
          } catch (e) {
            return { ...row, installations: [], error: (e as Error).message };
          }
        }),
      );
      const info = { ...base, configured: true, slug: cfg.slug, htmlUrl: cfg.htmlUrl, installUrl: d.app.installUrl(cfg), settingsUrl: d.app.settingsUrl(cfg), oauthSecretSet: !!d.app.oauthConfig(), apps };
      const received = d.watcher.status().webhook;
      const hook = await d.app.hookStatus(cfg).catch((e: Error) => ({ error: e.message }));
      return json({ ...info, installations: apps.flatMap((a) => a.installations), webhook: { ...hook, ...received, pollSeconds: d.watcher.pollSeconds() }, error: apps[0]!.error });
    }
    if (path === "/api/github-app/manifest" && method === "POST") {
      const b = await body<{ baseUrl?: string; owner?: string }>(req);
      let baseUrl: string;
      try {
        baseUrl = new URL(String(b.baseUrl ?? "")).origin;
      } catch {
        throw new HttpError(400, "baseUrl must be an absolute URL");
      }
      const owner = String(b.owner ?? "").trim();
      if (owner && !TARGET_RE.org.test(owner)) throw new HttpError(400, "invalid org name");
      const state = randomId(16);
      store.setRaw("githubAppState", `${state}:${Date.now() + 3_600_000}`);
      return json({ action: d.app.manifestUrl(owner, state), manifest: JSON.stringify(appManifest(baseUrl)) });
    }
    if (path === "/api/github-app/callback" && method === "GET") {
      const [state, exp] = (store.getRaw("githubAppState") ?? ":0").split(":");
      if (!state || url.searchParams.get("state") !== state || Number(exp) < Date.now()) throw new HttpError(400, "invalid or expired state");
      store.setRaw("githubAppState", ":0");
      const cfg = await d.app.convert(String(url.searchParams.get("code")));
      d.logs.publish("orchestrator", `[ghaar] GitHub App ${cfg.slug} created`);
      return redirect(d.app.installUrl(cfg));
    }
    if (path === "/api/github-app/setup" && method === "GET") {
      try {
        const r = await d.app.sync();
        void orch.reconcile();
        // Without auto-add the user picks repos next; with it, report what was added.
        return redirect(store.getSettings().autoAddNewRepos ? `/#targets:synced:${r.added.length}` : "/#targets:pick");
      } catch (e) {
        return redirect(`/#targets:error:${encodeURIComponent((e as Error).message)}`);
      }
    }
    if (path === "/api/github-app/available" && method === "GET") {
      try {
        return json(await d.app.available());
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if (path === "/api/github-app/select" && method === "POST") {
      const b = await body<{ picks?: { kind: "org" | "repo"; name: string }[]; profileId?: number }>(req);
      const profileId = intField(b.profileId, "profileId", 1, store.universalProfile().id);
      if (!store.getProfile(profileId)) throw new HttpError(400, "unknown profile");
      try {
        const added = await d.app.select(Array.isArray(b.picks) ? b.picks : [], profileId);
        void orch.reconcile();
        return json({ added });
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if (path === "/api/github-app/sync" && method === "POST") {
      try {
        const r = await d.app.sync();
        void orch.reconcile();
        return json(r);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if (path === "/api/github-app/oauth-secret" && method === "PUT") {
      const cfg = appParam();
      if (!cfg) throw new HttpError(409, "connect a GitHub App first");
      const { secret } = await body<{ secret?: string }>(req);
      const s = String(secret ?? "").trim();
      if (s && !/^[A-Za-z0-9_]{20,100}$/.test(s)) throw new HttpError(400, "that doesn't look like a GitHub App client secret");
      const { clientSecret: _old, ...rest } = cfg;
      store.setGitHubApp(s ? { ...rest, clientSecret: s } : rest);
      return json({ ok: true, githubLogin: !!s });
    }
    if (path === "/api/github-app/webhook" && method === "POST") {
      const cfg = appParam();
      if (!cfg) throw new HttpError(400, "no GitHub App is connected");
      const b = await body<{ publicUrl?: string }>(req);
      let publicUrl: string;
      try {
        publicUrl = new URL(String(b.publicUrl ?? "")).origin;
      } catch {
        throw new HttpError(400, "publicUrl must be an absolute URL");
      }
      // Without a secret every delivery would be rejected; mint one for this app on first use.
      const fresh = cfg.webhookSecret || store.getSettings().webhookSecret ? undefined : randomId(32);
      try {
        const url = await d.app.setHookUrl(cfg, publicUrl, fresh);
        if (fresh) store.setGitHubApp({ ...cfg, webhookSecret: fresh });
        return json({ url, secretCreated: !!fresh });
      } catch (e) {
        throw new HttpError(502, (e as Error).message);
      }
    }
    if (path === "/api/github-app/webhook/test" && method === "POST") {
      const cfg = appParam();
      if (!cfg) throw new HttpError(400, "no GitHub App is connected");
      try {
        await d.app.testHook(cfg);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      return json({ ok: true });
    }
    if (path === "/api/github-app" && method === "DELETE") {
      const id = url.searchParams.get("app");
      d.app.disconnect(id ? Number(id) : undefined);
      return json({ ok: true });
    }    // ---- settings ----
    if (path === "/api/settings" && method === "GET") return json({ ...store.getSettings(), webhookSecret: store.getSettings().webhookSecret ? "(set)" : "" });
    if (path === "/api/settings/schema" && method === "GET") return json(settingsView());
    if (path === "/api/settings" && method === "PUT") {
      try {
        const s = store.updateSettings(await body<Partial<Settings>>(req));
        void orch.reconcile();
        return json(s);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, (e as Error).message);
      }
    }
    if (path === "/api/settings/test-alert" && method === "POST") {
      const s = store.getSettings();
      const { channel } = await body<{ channel?: string }>(req);
      if (channel !== undefined && !CHANNELS.includes(channel as Channel)) throw new HttpError(400, `channel must be one of ${CHANNELS.join(", ")}`);
      const url: Record<Channel, string> = { discord: s.discordWebhook, slack: s.slackWebhook, ntfy: s.ntfyUrl };
      const which = channel ? [channel as Channel] : CHANNELS.filter((c) => url[c]);
      if (!which.length) throw new HttpError(400, "no alert destinations configured");
      const test: Alert = { title: "Test alert", message: "GHAAR (GitHub Automatic Actions Runner) alerts are working.", severity: "info", fields: [{ name: "sent by", value: who!.actor }] };
      const results = await Promise.all(
        which.map(async (c) => {
          const err = (await sendAlert(s, d.fetch, test, c))[0];
          return { channel: c, ok: !err, error: err ? err.slice(c.length + 2) : null };
        }),
      );
      return json({ ok: results.every((r) => r.ok), errors: results.filter((r) => !r.ok).map((r) => `${r.channel}: ${r.error}`), results });
    }

    // ---- cache ----
    if (path === "/api/cache" && method === "GET") {
      const ttlDays = store.getSettings().cacheTtlDays;
      const profiles = store.listProfiles();
      const images = (await d.docker.listImages("ghaar-cache/*")).map((i) => {
        const p = profiles.find((x) => orch.cacheRef(x) === i.ref);
        return {
          ...i,
          expiresAt: i.createdAt + ttlDays * 86_400_000,
          // which profile it serves, how it was made and when a runner last used it (#87)
          profile: p ? { id: p.id, name: p.name, prewarmable: p.autoCommitCache && !p.isolated } : null,
          prewarm: p ? (d.prewarm?.states.get(p.id) ?? null) : null,
          lastUsedAt: orch.cacheUsedAt.get(i.ref) ?? null,
        };
      });
      return json({ images, disk: await diskUsage(), ttlDays, actionsCache: d.cache ? { enabled: !!store.getSettings().localCacheUrl, ...d.cache.stats() } : null });
    }
    if (path === "/api/cache/clear" && method === "POST") {
      const b = await body<{ image?: string; all?: boolean; disk?: boolean }>(req);
      if (b.image) {
        if (!b.image.startsWith("ghaar-cache/")) throw new HttpError(400, "only ghaar-cache images can be cleared");
        await d.docker.rmi(b.image);
      }
      if (b.all) for (const i of await d.docker.listImages("ghaar-cache/*")) await d.docker.rmi(i.ref);
      if (b.all || b.disk) {
        for (const dir of CACHE_DISK_DIRS) {
          const p = join(d.cfg.dataDir, ".cache", dir);
          if (existsSync(p)) for (const e of readdirSync(p)) rmSync(join(p, e), { recursive: true, force: true });
          mkdirSync(p, { recursive: true });
        }
      }
      return json({ ok: true });
    }

    throw new HttpError(404, "not found");
  }

  /** MCP (#85): each tool call is a request through this same handler, with the caller's credentials. */
  async function mcp(req: Request, server: ServerLike): Promise<Response> {
    let msg: Record<string, unknown>;
    try {
      msg = (await req.json()) as Record<string, unknown>;
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const auth = { ...(req.headers.get("cookie") ? { cookie: req.headers.get("cookie")! } : {}), ...(req.headers.get("authorization") ? { authorization: req.headers.get("authorization")! } : {}) };
    const call = async (method: string, path: string, payload?: unknown) => {
      const r = await handle(new Request(new URL(path, req.url), { method, headers: { ...auth, "x-ghaar-via": "mcp", ...(payload === undefined ? {} : { "content-type": "application/json" }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }), server);
      const text = await r.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // a non-JSON reply (e.g. YAML) is passed on as text
      }
      return { status: r.status, body: parsed };
    };
    const res = await mcpHandle(msg, call, pkg.version);
    return res ? json(res) : new Response(null, { status: 202 });
  }

  const handle = async function handle(req: Request, server: ServerLike): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(d.indexHtml, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
    }
    // no-cache: after an upgrade the browser must not keep running the previous UI bundle.
    if (url.pathname === "/app.js") return new Response(d.appJs, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" } });
    if (url.pathname === "/healthz") return json({ ok: true });
    if (url.pathname === "/metrics") {
      const bearer = req.headers.get("authorization") === `Bearer ${d.cfg.metricsToken}`;
      if (!(d.cfg.metricsToken && bearer) && !store.validSession(parseCookies(req.headers.get("cookie"))[COOKIE])) {
        return new Response("unauthorized\n", { status: 401 });
      }
      const st = orch.status();
      const jobsByStatus: Record<string, number> = {};
      for (const j of store.listJobs(JOB_HISTORY_LIMIT)) jobsByStatus[j.status] = (jobsByStatus[j.status] ?? 0) + 1;
      const body = metrics.render({
        ...(d.lag ? { loop: d.lag.status() } : {}),
        runners: { active: st.capacity.active, standby: st.capacity.standby },
        capacityMax: st.capacity.max,
        jobsByStatus,
        github: { requests: d.gh.stats.requests, notModified: d.gh.stats.notModified, rateRemaining: d.gh.rate.remaining },
        rateLimits: d.watcher.rateLimits(),
      });
      return new Response(body, { headers: { "Content-Type": "text/plain; version=0.0.4" } });
    }
    if (url.pathname === "/api/agent/ws") {
      // Check it's a WebSocket upgrade before authenticating: a join token is single-use.
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket" || !d.nodes || !server.upgrade) return new Response("WebSocket upgrade required\n", { status: 426 });
      const data = d.nodes.authenticate(req.headers.get("authorization"));
      if (!data) return new Response("unauthorized\n", { status: 401 });
      // Bun answers the upgrade itself; the returned value is ignored.
      server.upgrade(req, { data });
      return undefined as unknown as Response;
    }
    // LAN actions/cache (#21): addressed by host name (<runner token>.ghaar-cache), never the UI or the API.
    if (cacheToken(url.host)) return (await d.cache?.handle(req, url)) ?? new Response("not found\n", { status: 404 });
    const term = /^\/api\/debug\/([a-f0-9]+)\/terminal$/.exec(url.pathname);
    if (term) {
      // A shell can reach the docker socket: browser sessions only (no API tokens), same origin only (no cross-site
      // WebSocket hijacking), and only for sessions debug mode created (#20).
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket" || !server.upgrade) return new Response("WebSocket upgrade required\n", { status: 426 });
      const termUser = store.session(parseCookies(req.headers.get("cookie"))[COOKIE]);
      if (!termUser) return new Response("unauthorized\n", { status: 401 });
      if (termUser.role !== "admin") return new Response("the debug terminal needs the admin role\n", { status: 403 });
      const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
      let origin: string | null = null;
      try {
        origin = new URL(req.headers.get("origin") ?? "").host;
      } catch {
        origin = null;
      }
      if (!origin || origin !== host) return new Response("cross-origin terminal refused\n", { status: 403 });
      if (!d.debug?.get(term[1]!)) return new Response("no such debug session\n", { status: 404 });
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]!.trim() ?? server.requestIP?.(req)?.address ?? "";
      server.upgrade(req, { data: { kind: "terminal", session: term[1]!, actor: termUser.login === "admin" ? "admin" : `github:${termUser.login}`, ip } });
      return undefined as unknown as Response;
    }
    if (url.pathname === "/badge.svg") {
      const token = url.searchParams.get("token");
      const allowed = store.getSettings().publicBadge || (!!d.cfg.metricsToken && token === d.cfg.metricsToken) || store.validSession(parseCookies(req.headers.get("cookie"))[COOKIE]);
      if (!allowed) return new Response("not found", { status: 404 });
      const st = orch.status();
      const { value, color } = badgeState({ draining: st.draining, active: st.capacity.active, max: st.capacity.max });
      return new Response(badgeSvg("GHAAR", value, color), { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-cache, max-age=0" } });
    }
    if (!url.pathname.startsWith("/api/")) return new Response("not found", { status: 404 });
    // Audit every mutating call by a signed-in user, and every login/setup attempt (incl. failures).
    const isAuth = url.pathname === "/api/auth/login" || url.pathname === "/api/auth/setup";
    const who = caller(req);
    const audited = req.method !== "GET" && url.pathname !== "/api/webhooks/github" && (isAuth || who !== null);
    const raw = audited ? await req.clone().text() : "";
    let res: Response;
    try {
      res = await api(req, server, url, who);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.message }, e.status);
      else {
        const msg = (e as Error).message;
        res = json({ error: msg }, msg.includes("UNIQUE constraint") ? 409 : 500);
      }
    }
    if (audited) {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]!.trim() ?? server.requestIP?.(req)?.address ?? "";
      const via = req.headers.get("x-ghaar-via") === "mcp" ? "mcp:" : "";
      store.addAudit({ actor: `${via}${who?.actor ?? "admin"}`, action: isAuth ? url.pathname.slice("/api/auth/".length) : `${req.method} ${url.pathname}`, status: res.status, ip, detail: redact(raw) });
    }
    return res;
  };
  return handle;
}
