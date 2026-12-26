import { Database } from "bun:sqlite";
import { SETTINGS, storedValue } from "./settings-schema.ts";
import { decrypt, encrypt, randomId } from "./crypto.ts";
import type { AppConfig } from "./github-app.ts";
import type { Role } from "./auth.ts";
import type { ScanResult } from "./workflow-scan.ts";
import type { StepTiming } from "./steps.ts";
import type { HostInventory } from "./host.ts";
import { DEFAULT_PRIORITY_BRANCHES, type Credential, type ForkPolicy, type JobRecord, type JobStatus, type Profile, type ResourceLimits, type Settings, type Target, type TargetKind } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, image TEXT NOT NULL DEFAULT '',
  entrypoint TEXT NOT NULL DEFAULT '', extra_flags TEXT NOT NULL DEFAULT '', labels TEXT NOT NULL DEFAULT '[]',
  auto_commit_cache INTEGER NOT NULL DEFAULT 1, min_standby INTEGER NOT NULL DEFAULT 0,
  max_job_minutes INTEGER NOT NULL DEFAULT 60, is_universal INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, token_enc TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL UNIQUE, profile_id INTEGER NOT NULL,
  credential_id INTEGER, max_concurrency INTEGER NOT NULL DEFAULT 2, min_warm INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, status INTEGER NOT NULL,
  ip TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, join_hash TEXT UNIQUE, join_expires_at INTEGER,
  secret_hash TEXT UNIQUE, labels TEXT NOT NULL DEFAULT '[]', max_runners INTEGER NOT NULL DEFAULT 2,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_seen_at INTEGER, inventory TEXT, version TEXT);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  last_used_at INTEGER);
CREATE TABLE IF NOT EXISTS usage (
  day TEXT NOT NULL, target TEXT NOT NULL, profile TEXT NOT NULL, jobs INTEGER NOT NULL, seconds INTEGER NOT NULL,
  PRIMARY KEY (day, target, profile));
CREATE TABLE IF NOT EXISTS outcomes (
  repo TEXT NOT NULL, workflow TEXT NOT NULL, job TEXT NOT NULL, sha TEXT NOT NULL, attempt INTEGER NOT NULL,
  conclusion TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, workflow, job, sha, attempt));
CREATE TABLE IF NOT EXISTS step_timings (
  repo TEXT NOT NULL, workflow TEXT NOT NULL, job TEXT NOT NULL, step TEXT NOT NULL, seconds REAL NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS step_timings_at ON step_timings (at);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, job_name TEXT NOT NULL, profile TEXT NOT NULL,
  runner TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL, duration_sec INTEGER NOT NULL,
  status TEXT NOT NULL, exit_code INTEGER NOT NULL, log TEXT NOT NULL);
`;

type Row = Record<string, any>;

/** Columns added after the first release: [table, column, definition]. Applied in order when missing. */
const COLUMN_MIGRATIONS: [string, string, string][] = [
  ["credentials", "installation_id", "INTEGER"], // GitHub App installation credentials
  ["targets", "disabled_reason", "TEXT"], // why sync disabled a target
  ["profiles", "limits", "TEXT NOT NULL DEFAULT '{}'"], // resource limits (#13)
  ["profiles", "isolated", "INTEGER NOT NULL DEFAULT 0"], // no docker socket / host caches (#12)
  ["targets", "fork_policy", "TEXT NOT NULL DEFAULT 'block'"], // fork PR handling (#12)
  ["targets", "fork_profile_id", "INTEGER"],
  ["targets", "label_aliases", "TEXT NOT NULL DEFAULT '[]'"], // label aliases (#7)
  ["targets", "accept_unlabelled", "INTEGER NOT NULL DEFAULT 0"],
  ["targets", "daily_minutes", "INTEGER NOT NULL DEFAULT 0"], // quotas (#36)
  ["targets", "priority_branches", `TEXT NOT NULL DEFAULT '["main","master","release/*"]'`], // priority lanes (#19)
  ["profiles", "node_labels", "TEXT NOT NULL DEFAULT '[]'"], // required node labels (#16)
  ["nodes", "standby", "TEXT NOT NULL DEFAULT '{}'"], // opt-in per-node standby (#17)
  ["profiles", "debug_minutes", "INTEGER NOT NULL DEFAULT 0"], // keep failed containers (#20)
  ["sessions", "login", "TEXT NOT NULL DEFAULT 'admin'"], // users + roles (#24)
  ["sessions", "role", "TEXT NOT NULL DEFAULT 'admin'"],
  ["profiles", "size_caps", "TEXT NOT NULL DEFAULT '{}'"], // label-based sizing caps (#53)
  ["profiles", "egress_audit", "INTEGER NOT NULL DEFAULT 0"], // egress audit (#61)
  ["jobs", "cleanup", "TEXT"], // post-job cleanup verification (#62)
  ["nodes", "gpu_labels", "INTEGER NOT NULL DEFAULT 1"], // automatic GPU labels (#72)
  ["targets", "node_affinity", `TEXT NOT NULL DEFAULT '{"prefer":[],"avoid":[]}'`], // prefer / avoid nodes (#16)
  ["jobs", "resources", "TEXT"], // measured peaks + estimate (#92)
  ["jobs", "phases", "TEXT"], // start-latency breakdown (#86)
];

const affinity = (t: TargetInput) => JSON.stringify({ prefer: t.preferNodes ?? [], avoid: t.avoidNodes ?? [] });

function toProfile(r: Row): Profile {
  return {
    id: r.id,
    name: r.name,
    image: r.image,
    entrypoint: r.entrypoint,
    extraFlags: r.extra_flags,
    labels: JSON.parse(r.labels),
    autoCommitCache: !!r.auto_commit_cache,
    minStandby: r.min_standby,
    maxJobMinutes: r.max_job_minutes,
    isUniversal: !!r.is_universal,
    limits: JSON.parse(r.limits),
    isolated: !!r.isolated,
    nodeLabels: JSON.parse(r.node_labels),
    debugMinutes: r.debug_minutes,
    sizeCaps: JSON.parse(r.size_caps),
    egressAudit: !!r.egress_audit,
  };
}

function toTarget(r: Row): Target {
  return {
    id: r.id,
    kind: r.kind as TargetKind,
    name: r.name,
    profileId: r.profile_id,
    credentialId: r.credential_id,
    maxConcurrency: r.max_concurrency,
    minWarm: r.min_warm,
    enabled: !!r.enabled,
    disabledReason: r.disabled_reason ?? null,
    forkPolicy: r.fork_policy as ForkPolicy,
    forkProfileId: r.fork_profile_id ?? null,
    labelAliases: JSON.parse(r.label_aliases),
    acceptUnlabelled: !!r.accept_unlabelled,
    priorityBranches: JSON.parse(r.priority_branches),
    dailyMinutes: r.daily_minutes,
    preferNodes: JSON.parse(r.node_affinity).prefer,
    avoidNodes: JSON.parse(r.node_affinity).avoid,
  };
}

function toJob(r: Row): JobRecord {
  return {
    id: r.id,
    target: r.target,
    jobName: r.job_name,
    profile: r.profile,
    runner: r.runner,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationSec: r.duration_sec,
    status: r.status as JobStatus,
    exitCode: r.exit_code,
    log: r.log,
    cleanup: r.cleanup ? JSON.parse(r.cleanup) : null,
    resources: r.resources ? JSON.parse(r.resources) : null,
    phases: r.phases ? JSON.parse(r.phases) : null,
  };
}

export type ProfileInput = Omit<Profile, "id" | "isUniversal" | "limits" | "isolated" | "nodeLabels" | "debugMinutes" | "sizeCaps" | "egressAudit"> & { limits?: ResourceLimits; isolated?: boolean; nodeLabels?: string[]; debugMinutes?: number; sizeCaps?: Profile["sizeCaps"]; egressAudit?: boolean };
export type TargetInput = Omit<Target, "id" | "disabledReason" | "forkPolicy" | "forkProfileId" | "labelAliases" | "acceptUnlabelled" | "priorityBranches" | "dailyMinutes" | "preferNodes" | "avoidNodes"> & Partial<Pick<Target, "forkPolicy" | "forkProfileId" | "labelAliases" | "acceptUnlabelled" | "priorityBranches" | "dailyMinutes" | "preferNodes" | "avoidNodes">>;

export interface Outcome {
  repo: string;
  workflow: string;
  job: string;
  sha: string;
  attempt: number;
  conclusion: string;
}

export interface FlakyJob {
  repo: string;
  workflow: string;
  job: string;
  /** Commits on which the job both failed and passed (last 90 days). */
  commits: number;
  lastAt: number;
  lastSha: string;
}

/** Only pass/fail say anything about flakiness (cancelled/skipped don't). */
const FLAKY_CONCLUSIONS = ["success", "failure"];
const OUTCOME_TTL_MS = 90 * 24 * 3600 * 1000;
/** One recent week plus a four-week baseline (#40). */
const STEP_TTL_MS = 35 * 24 * 3600 * 1000;

export interface NodeRecord {
  id: number;
  name: string;
  labels: string[];
  maxRunners: number;
  enabled: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  inventory: HostInventory | null;
  version: string | null;
  /** Has a pending join token (not yet joined, or re-joining). */
  joinPending: boolean;
  /** Opt-in warm standby: profile name → runners kept ready on this node (#17). Empty = on demand only. */
  standby: Record<string, number>;
  /** Detected GPUs add `gpu` / `gpu-<vendor>` labels (#72); false opts out. */
  gpuLabels: boolean;
}

const JOIN_TTL_MS = 24 * 3600 * 1000;

function toNode(r: Row): NodeRecord {
  return {
    id: r.id,
    name: r.name,
    labels: JSON.parse(r.labels),
    maxRunners: r.max_runners,
    enabled: !!r.enabled,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at ?? null,
    inventory: r.inventory ? JSON.parse(r.inventory) : null,
    version: r.version ?? null,
    joinPending: r.join_hash !== null,
    standby: JSON.parse(r.standby),
    gpuLabels: !!r.gpu_labels,
  };
}

export interface ApiToken {
  id: number;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

function sha256(s: string): string {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}

export interface UsageRow {
  day: string;
  target: string;
  profile: string;
  jobs: number;
  seconds: number;
}

/** YYYY-MM-DD in UTC. */
export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const JOB_HISTORY_LIMIT = 500;
export const AUDIT_LIMIT = 5000;

export interface AuditEntry {
  id: number;
  at: number;
  /** "admin" until multi-user lands (#24). */
  actor: string;
  /** e.g. "PUT /api/targets/3" or "login" */
  action: string;
  status: number;
  ip: string;
  /** Request body with secrets redacted, truncated. */
  detail: string;
}

type ProxmoxKey = "proxmoxUrl" | "proxmoxTokenId" | "proxmoxSecret" | "proxmoxNode" | "proxmoxTemplate" | "proxmoxMaxVms" | "proxmoxIdleMinutes" | "proxmoxJoinUrl";

export class Store {
  readonly db: Database;
  /** Backup written before migrating this database (null if none was needed). */
  backupPath: string | null = null;
  /** Number of schema migrations this build knows (shown as the schema version). */
  static readonly schemaVersion = COLUMN_MIGRATIONS.length;

  constructor(
    path: string,
    private key: Buffer,
    private defaults: Omit<Settings, "autoAddNewRepos" | "publicBadge" | "sizedLabels" | "slackWebhook" | "queueWaitSlo" | "diskLowPct" | "diskHighPct" | "diskCriticalPct" | "diskPruneBuildCache" | "egressAlertNew" | "scanAlertNew" | "rateAlertPct" | "maintenanceWindows" | "maintenanceLeadMinutes" | "hostedPricePerMinute" | "prepullAt" | "localCacheUrl" | "localCacheMaxGb" | "githubRoleMap" | "alertRoutes" | "alertQuietHours" | ProxmoxKey> & Partial<Pick<Settings, "autoAddNewRepos" | "publicBadge" | "sizedLabels" | "slackWebhook" | "queueWaitSlo" | "diskLowPct" | "diskHighPct" | "diskCriticalPct" | "diskPruneBuildCache" | "egressAlertNew" | "scanAlertNew" | "rateAlertPct" | "maintenanceWindows" | "maintenanceLeadMinutes" | "hostedPricePerMinute" | "prepullAt" | "localCacheUrl" | "localCacheMaxGb" | "githubRoleMap" | "alertRoutes" | "alertQuietHours" | ProxmoxKey>> & { minStandbyRunners: number; maxJobMinutes: number },
    private now: () => number = Date.now,
  ) {
    this.db = new Database(path, { create: true });
    // NORMAL is crash-safe under WAL and skips the per-commit fsync that stalled the whole UI while runners saturated the disk.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const existing = !!this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profiles'").get();
    this.db.exec(SCHEMA);
    const hasColumn = (table: string, column: string) =>
      (this.db.query(`PRAGMA table_info(${table})`).all() as Row[]).some((c) => c.name === column);
    const pending = COLUMN_MIGRATIONS.filter(([table, column]) => !hasColumn(table, column));
    if (pending.length && existing && path !== ":memory:") {
      // Upgrading an existing install: keep a consistent copy first (VACUUM INTO is WAL-safe).
      this.backupPath = `${path}.bak-${this.now()}`;
      this.db.query("VACUUM INTO ?").run(this.backupPath);
    }
    for (const [table, column, ddl] of pending) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    if (!this.db.query("SELECT 1 FROM profiles WHERE is_universal = 1").get()) {
      this.db
        .query(
          "INSERT INTO profiles (name, image, labels, auto_commit_cache, min_standby, max_job_minutes, is_universal) VALUES ('universal', '', '[]', 1, ?, ?, 1)",
        )
        .run(defaults.minStandbyRunners, defaults.maxJobMinutes);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- settings ----
  getRaw(key: string): string | null {
    const r = this.db.query("SELECT value FROM settings WHERE key = ?").get(key) as Row | null;
    return r ? r.value : null;
  }

  setRaw(key: string, value: string): void {
    this.db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  getSettings(): Settings {
    const d = this.defaults;
    const num = (k: string, f: number) => {
      const v = this.getRaw(k);
      return v === null ? f : Number(v);
    };
    const str = (k: string, f: string) => this.getRaw(k) ?? f;
    return {
      globalMaxRunners: num("globalMaxRunners", d.globalMaxRunners),
      pollInterval: num("pollInterval", d.pollInterval),
      cacheTtlDays: num("cacheTtlDays", d.cacheTtlDays),
      discordWebhook: str("discordWebhook", d.discordWebhook),
      ntfyUrl: str("ntfyUrl", d.ntfyUrl),
      slackWebhook: str("slackWebhook", d.slackWebhook ?? ""),
      queueWaitSlo: str("queueWaitSlo", d.queueWaitSlo ?? ""),
      diskLowPct: num("diskLowPct", d.diskLowPct ?? 15),
      diskHighPct: num("diskHighPct", d.diskHighPct ?? 25),
      diskCriticalPct: num("diskCriticalPct", d.diskCriticalPct ?? 5),
      diskPruneBuildCache: (this.getRaw("diskPruneBuildCache") ?? String(d.diskPruneBuildCache ?? false)) === "true",
      egressAlertNew: (this.getRaw("egressAlertNew") ?? String(d.egressAlertNew ?? false)) === "true",
      scanAlertNew: (this.getRaw("scanAlertNew") ?? String(d.scanAlertNew ?? false)) === "true",
      rateAlertPct: num("rateAlertPct", d.rateAlertPct ?? 10),
      webhookSecret: str("webhookSecret", d.webhookSecret),
      autoAddNewRepos: (this.getRaw("autoAddNewRepos") ?? String(d.autoAddNewRepos ?? false)) === "true",
      maintenanceWindows: str("maintenanceWindows", d.maintenanceWindows ?? ""),
      maintenanceLeadMinutes: num("maintenanceLeadMinutes", d.maintenanceLeadMinutes ?? 30),
      hostedPricePerMinute: str("hostedPricePerMinute", d.hostedPricePerMinute ?? "0.008"),
      prepullAt: str("prepullAt", d.prepullAt ?? ""),
      localCacheUrl: str("localCacheUrl", d.localCacheUrl ?? "").replace(/\/+$/, ""),
      localCacheMaxGb: num("localCacheMaxGb", d.localCacheMaxGb ?? 10),
      githubRoleMap: str("githubRoleMap", d.githubRoleMap ?? ""),
      alertRoutes: str("alertRoutes", d.alertRoutes ?? ""),
      alertQuietHours: str("alertQuietHours", d.alertQuietHours ?? ""),
      proxmoxUrl: str("proxmoxUrl", d.proxmoxUrl ?? "").replace(/\/+$/, ""),
      proxmoxTokenId: str("proxmoxTokenId", d.proxmoxTokenId ?? ""),
      proxmoxSecret: str("proxmoxSecret", d.proxmoxSecret ?? ""),
      proxmoxNode: str("proxmoxNode", d.proxmoxNode ?? ""),
      proxmoxTemplate: num("proxmoxTemplate", d.proxmoxTemplate ?? 0),
      proxmoxMaxVms: num("proxmoxMaxVms", d.proxmoxMaxVms ?? 0),
      proxmoxIdleMinutes: num("proxmoxIdleMinutes", d.proxmoxIdleMinutes ?? 10),
      proxmoxJoinUrl: str("proxmoxJoinUrl", d.proxmoxJoinUrl ?? "").replace(/\/+$/, ""),
      publicBadge: (this.getRaw("publicBadge") ?? String(d.publicBadge ?? false)) === "true",
      sizedLabels: (this.getRaw("sizedLabels") ?? String(d.sizedLabels ?? false)) === "true",
    };
  }

  updateSettings(patch: Partial<Settings>): Settings {
    for (const [k, v] of Object.entries(patch)) {
      const def = SETTINGS.find((s) => s.editable && s.key === k);
      if (def && v !== undefined) this.setRaw(k, storedValue(def, v));
    }
    return this.getSettings();
  }

  // ---- auth ----
  hasPassword(): boolean {
    return this.getRaw("adminPasswordHash") !== null;
  }

  async setPassword(password: string): Promise<void> {
    if (password.length < 8) throw new Error("password must be at least 8 characters");
    this.setRaw("adminPasswordHash", await Bun.password.hash(password));
  }

  async checkPassword(password: string): Promise<boolean> {
    const hash = this.getRaw("adminPasswordHash");
    return hash !== null && (await Bun.password.verify(password, hash));
  }

  /** A browser session; the password login is the break-glass admin, GitHub sign-ins carry their login + role (#24). */
  createSession(login = "admin", role: Role = "admin"): string {
    const token = randomId(32);
    this.db.query("INSERT INTO sessions (token, expires_at, login, role) VALUES (?, ?, ?, ?)").run(token, this.now() + SESSION_TTL_MS, login, role);
    return token;
  }

  session(token: string | undefined): { login: string; role: Role } | null {
    if (!token) return null;
    this.db.query("DELETE FROM sessions WHERE expires_at < ?").run(this.now());
    return (this.db.query("SELECT login, role FROM sessions WHERE token = ?").get(token) as { login: string; role: Role } | null) ?? null;
  }

  validSession(token: string | undefined): boolean {
    return this.session(token) !== null;
  }

  // ---- remote nodes (#15) ----
  /** Registers a node and returns its one-time join token (valid for a day). */
  createNode(n: { name: string; labels?: string[]; maxRunners?: number }): { node: NodeRecord; joinToken: string } {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(n.name)) throw new Error("node name: lowercase letters, digits and -, up to 40");
    if (n.name === "local") throw new Error('"local" is the controller itself');
    const joinToken = `ghaarjoin_${randomId(24)}`;
    const r = this.db
      .query("INSERT INTO nodes (name, join_hash, join_expires_at, labels, max_runners, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
      .get(n.name, sha256(joinToken), this.now() + JOIN_TTL_MS, JSON.stringify(n.labels ?? []), n.maxRunners ?? 2, this.now()) as Row;
    return { node: toNode(r), joinToken };
  }

  /** A fresh join token for an existing node; its old secret stops working. */
  rejoinNode(id: number): string | null {
    const joinToken = `ghaarjoin_${randomId(24)}`;
    const r = this.db.query("UPDATE nodes SET join_hash = ?, join_expires_at = ?, secret_hash = NULL WHERE id = ? RETURNING id").get(sha256(joinToken), this.now() + JOIN_TTL_MS, id);
    return r ? joinToken : null;
  }

  listNodes(): NodeRecord[] {
    return (this.db.query("SELECT * FROM nodes ORDER BY name").all() as Row[]).map(toNode);
  }

  getNode(id: number): NodeRecord | null {
    const r = this.db.query("SELECT * FROM nodes WHERE id = ?").get(id) as Row | null;
    return r ? toNode(r) : null;
  }

  updateNode(id: number, n: { labels: string[]; maxRunners: number; enabled: boolean; standby?: Record<string, number>; gpuLabels?: boolean }): NodeRecord | null {
    const r = this.db
      .query("UPDATE nodes SET labels = ?, max_runners = ?, enabled = ?, standby = ?, gpu_labels = ? WHERE id = ? RETURNING *")
      .get(JSON.stringify(n.labels), n.maxRunners, n.enabled ? 1 : 0, JSON.stringify(n.standby ?? {}), n.gpuLabels === false ? 0 : 1, id) as Row | null;
    return r ? toNode(r) : null;
  }

  deleteNodeByName(name: string): void {
    this.db.query("DELETE FROM nodes WHERE name = ?").run(name);
  }

  deleteNode(id: number): boolean {
    return this.db.query("DELETE FROM nodes WHERE id = ?").run(id).changes > 0;
  }

  /**
   * Who is connecting: a node secret, or a one-time join token (consumed here; the node gets a new secret).
   * Returns null for unknown, used, expired or disabled credentials.
   */
  authenticateNode(token: string | undefined): { node: NodeRecord; secret?: string } | null {
    if (!token) return null;
    const hash = sha256(token);
    if (token.startsWith("ghaarjoin_")) {
      const secret = `ghaarnode_${randomId(32)}`;
      const r = this.db
        .query("UPDATE nodes SET join_hash = NULL, join_expires_at = NULL, secret_hash = ? WHERE join_hash = ? AND join_expires_at >= ? AND enabled = 1 RETURNING *")
        .get(sha256(secret), hash, this.now()) as Row | null;
      return r ? { node: toNode(r), secret } : null;
    }
    const r = this.db.query("SELECT * FROM nodes WHERE secret_hash = ? AND enabled = 1").get(hash) as Row | null;
    return r ? { node: toNode(r) } : null;
  }

  nodeSeen(id: number, info: { inventory: HostInventory; version?: string }): void {
    this.db.query("UPDATE nodes SET last_seen_at = ?, inventory = ?, version = COALESCE(?, version) WHERE id = ?").run(this.now(), JSON.stringify(info.inventory), info.version ?? null, id);
  }

  // ---- API tokens (#48): for the CLI and scripts; only a hash is stored ----
  createApiToken(name: string): { token: string; info: ApiToken } {
    if (!/^[\w .-]{1,64}$/.test(name)) throw new Error("token name: 1-64 letters, digits, space . _ -");
    const token = `ghaar_${randomId(24)}`;
    const r = this.db
      .query("INSERT INTO api_tokens (name, hash, created_at) VALUES (?, ?, ?) RETURNING id, name, created_at AS createdAt, last_used_at AS lastUsedAt")
      .get(name, sha256(token), this.now()) as ApiToken;
    return { token, info: r };
  }

  listApiTokens(): ApiToken[] {
    return this.db.query("SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM api_tokens ORDER BY name").all() as ApiToken[];
  }

  deleteApiToken(id: number): boolean {
    return this.db.query("DELETE FROM api_tokens WHERE id = ?").run(id).changes > 0;
  }

  /** The token's name when valid (and marks it used), else null. */
  apiTokenName(token: string | undefined): string | null {
    if (!token?.startsWith("ghaar_")) return null;
    const r = this.db.query("UPDATE api_tokens SET last_used_at = ? WHERE hash = ? RETURNING name").get(this.now(), sha256(token)) as Row | null;
    return r?.name ?? null;
  }

  deleteSession(token: string): void {
    this.db.query("DELETE FROM sessions WHERE token = ?").run(token);
  }

  // ---- profiles ----
  listProfiles(): Profile[] {
    return (this.db.query("SELECT * FROM profiles ORDER BY is_universal DESC, name").all() as Row[]).map(toProfile);
  }

  getProfile(id: number): Profile | null {
    const r = this.db.query("SELECT * FROM profiles WHERE id = ?").get(id) as Row | null;
    return r ? toProfile(r) : null;
  }

  universalProfile(): Profile {
    return toProfile(this.db.query("SELECT * FROM profiles WHERE is_universal = 1").get() as Row);
  }

  createProfile(p: ProfileInput): Profile {
    const r = this.db
      .query(
        "INSERT INTO profiles (name, image, entrypoint, extra_flags, labels, auto_commit_cache, min_standby, max_job_minutes, limits, isolated, node_labels, debug_minutes, size_caps, egress_audit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
      )
      .get(p.name, p.image, p.entrypoint, p.extraFlags, JSON.stringify(p.labels), p.autoCommitCache ? 1 : 0, p.minStandby, p.maxJobMinutes, JSON.stringify(p.limits ?? {}), p.isolated ? 1 : 0, JSON.stringify(p.nodeLabels ?? []), p.debugMinutes ?? 0, JSON.stringify(p.sizeCaps ?? {}), p.egressAudit ? 1 : 0) as Row;
    return toProfile(r);
  }

  updateProfile(id: number, p: ProfileInput): Profile | null {
    const r = this.db
      .query(
        "UPDATE profiles SET name = ?, image = ?, entrypoint = ?, extra_flags = ?, labels = ?, auto_commit_cache = ?, min_standby = ?, max_job_minutes = ?, limits = ?, isolated = ?, node_labels = ?, debug_minutes = ?, size_caps = ?, egress_audit = ? WHERE id = ? RETURNING *",
      )
      .get(p.name, p.image, p.entrypoint, p.extraFlags, JSON.stringify(p.labels), p.autoCommitCache ? 1 : 0, p.minStandby, p.maxJobMinutes, JSON.stringify(p.limits ?? {}), p.isolated ? 1 : 0, JSON.stringify(p.nodeLabels ?? []), p.debugMinutes ?? 0, JSON.stringify(p.sizeCaps ?? {}), p.egressAudit ? 1 : 0, id) as Row | null;
    return r ? toProfile(r) : null;
  }

  deleteProfile(id: number): void {
    const p = this.getProfile(id);
    if (!p) throw new Error("profile not found");
    if (p.isUniversal) throw new Error("the universal profile cannot be deleted");
    if (this.db.query("SELECT 1 FROM targets WHERE profile_id = ?").get(id)) throw new Error("profile is in use by a target");
    this.db.query("DELETE FROM profiles WHERE id = ?").run(id);
  }

  // ---- credentials ----
  listCredentials(): Credential[] {
    return (this.db.query("SELECT id, name, created_at, installation_id FROM credentials ORDER BY name").all() as Row[]).map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      kind: r.installation_id === null ? "pat" : "app",
    }));
  }

  createCredential(name: string, token: string): Credential {
    if (!name || !token) throw new Error("name and token are required");
    const r = this.db
      .query("INSERT INTO credentials (name, token_enc, created_at) VALUES (?, ?, ?) RETURNING id, name, created_at")
      .get(name, encrypt(this.key, token), this.now()) as Row;
    return { id: r.id, name: r.name, createdAt: r.created_at, kind: "pat" };
  }

  /** Credential backed by a GitHub App installation (tokens are minted on demand). Returns its id. */
  upsertAppCredential(name: string, installationId: number): number {
    const existing = this.db.query("SELECT id FROM credentials WHERE installation_id = ?").get(installationId) as Row | null;
    if (existing) {
      this.db.query("UPDATE credentials SET name = ? WHERE id = ?").run(name, existing.id);
      return existing.id;
    }
    const r = this.db
      .query("INSERT INTO credentials (name, token_enc, created_at, installation_id) VALUES (?, '', ?, ?) RETURNING id")
      .get(name, this.now(), installationId) as Row;
    return r.id;
  }

  updateCredentialToken(id: number, token: string): void {
    this.db.query("UPDATE credentials SET token_enc = ?, installation_id = NULL WHERE id = ?").run(encrypt(this.key, token), id);
  }

  getCredentialSource(id: number | null): { token: string } | { installationId: number } | null {
    if (id === null) return null;
    const r = this.db.query("SELECT token_enc, installation_id FROM credentials WHERE id = ?").get(id) as Row | null;
    if (!r) return null;
    return r.installation_id === null ? { token: decrypt(this.key, r.token_enc) } : { installationId: r.installation_id };
  }

  hasCredential(id: number | null): boolean {
    return id !== null && !!this.db.query("SELECT 1 FROM credentials WHERE id = ?").get(id);
  }

  deleteCredential(id: number): void {
    if (this.db.query("SELECT 1 FROM targets WHERE credential_id = ?").get(id)) throw new Error("credential is in use by a target");
    this.db.query("DELETE FROM credentials WHERE id = ?").run(id);
  }

  // ---- workflow risk scan (#63) ----
  scanResult(targetId: number): ScanResult | null {
    const raw = this.getRaw(`scan:${targetId}`);
    return raw ? (JSON.parse(raw) as ScanResult) : null;
  }

  saveScan(targetId: number, r: ScanResult): void {
    this.setRaw(`scan:${targetId}`, JSON.stringify(r));
  }

  // ---- GitHub Apps (#75: one per account/org; the single "githubApp" key of older versions is read too) ----
  getGitHubApps(): AppConfig[] {
    const raw = this.getRaw("githubApps");
    const apps = raw ? (JSON.parse(decrypt(this.key, raw)) as AppConfig[]) : [];
    const legacy = this.getRaw("githubApp");
    const old = legacy ? (JSON.parse(decrypt(this.key, legacy)) as AppConfig) : null;
    return old && !apps.some((a) => a.id === old.id) ? [old, ...apps] : apps;
  }

  /** The first app (Sign in with GitHub and single-app callers). */
  getGitHubApp(): AppConfig | null {
    return this.getGitHubApps()[0] ?? null;
  }

  /** Adds an app or replaces the one with the same id. */
  setGitHubApp(cfg: AppConfig): void {
    const apps = this.getGitHubApps();
    const i = apps.findIndex((a) => a.id === cfg.id);
    if (i >= 0) apps[i] = cfg;
    else apps.push(cfg);
    this.writeApps(apps);
  }

  removeGitHubApp(id: number): void {
    this.writeApps(this.getGitHubApps().filter((a) => a.id !== id));
  }

  clearGitHubApp(): void {
    this.writeApps([]);
  }

  private writeApps(apps: AppConfig[]): void {
    this.db.query("DELETE FROM settings WHERE key = 'githubApp'").run();
    if (apps.length) this.setRaw("githubApps", encrypt(this.key, JSON.stringify(apps)));
    else this.db.query("DELETE FROM settings WHERE key = 'githubApps'").run();
  }

  // ---- targets ----
  listTargets(): Target[] {
    return (this.db.query("SELECT * FROM targets ORDER BY name").all() as Row[]).map(toTarget);
  }

  getTarget(id: number): Target | null {
    const r = this.db.query("SELECT * FROM targets WHERE id = ?").get(id) as Row | null;
    return r ? toTarget(r) : null;
  }

  createTarget(t: TargetInput): Target {
    const r = this.db
      .query(
        "INSERT INTO targets (kind, name, profile_id, credential_id, max_concurrency, min_warm, enabled, fork_policy, fork_profile_id, label_aliases, accept_unlabelled, priority_branches, daily_minutes, node_affinity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
      )
      .get(t.kind, t.name, t.profileId, t.credentialId, t.maxConcurrency, t.minWarm, t.enabled ? 1 : 0, t.forkPolicy ?? "block", t.forkProfileId ?? null, JSON.stringify(t.labelAliases ?? []), t.acceptUnlabelled ? 1 : 0, JSON.stringify(t.priorityBranches ?? DEFAULT_PRIORITY_BRANCHES), t.dailyMinutes ?? 0, affinity(t)) as Row;
    return toTarget(r);
  }

  updateTarget(id: number, t: TargetInput): Target | null {
    const r = this.db
      .query(
        "UPDATE targets SET kind = ?, name = ?, profile_id = ?, credential_id = ?, max_concurrency = ?, min_warm = ?, enabled = ?, disabled_reason = NULL, fork_policy = ?, fork_profile_id = ?, label_aliases = ?, accept_unlabelled = ?, priority_branches = ?, daily_minutes = ?, node_affinity = ? WHERE id = ? RETURNING *",
      )
      .get(t.kind, t.name, t.profileId, t.credentialId, t.maxConcurrency, t.minWarm, t.enabled ? 1 : 0, t.forkPolicy ?? "block", t.forkProfileId ?? null, JSON.stringify(t.labelAliases ?? []), t.acceptUnlabelled ? 1 : 0, JSON.stringify(t.priorityBranches ?? DEFAULT_PRIORITY_BRANCHES), t.dailyMinutes ?? 0, affinity(t), id) as Row | null;
    return r ? toTarget(r) : null;
  }

  /** Enable/disable on behalf of GitHub App sync, recording why (null reason = user-controlled again). */
  setTargetSyncState(id: number, enabled: boolean, reason: string | null): void {
    this.db.query("UPDATE targets SET enabled = ?, disabled_reason = ? WHERE id = ?").run(enabled ? 1 : 0, reason, id);
  }

  deleteTarget(id: number): void {
    this.db.query("DELETE FROM targets WHERE id = ?").run(id);
  }

  // ---- audit ----
  addAudit(e: Omit<AuditEntry, "id" | "at">): void {
    this.db
      .query("INSERT INTO audit (at, actor, action, status, ip, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.now(), e.actor, e.action, e.status, e.ip, e.detail);
    this.db.query("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?").run(AUDIT_LIMIT);
  }

  listAudit(limit = 200): AuditEntry[] {
    return this.db.query("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(limit) as AuditEntry[];
  }

  // ---- flaky jobs (#41) ----
  /**
   * Records a completed job attempt (from workflow_job webhooks). Returns true when this outcome makes the job
   * flaky for that commit: it both failed and succeeded on the same sha.
   */
  recordOutcome(o: Outcome): boolean {
    if (!FLAKY_CONCLUSIONS.includes(o.conclusion)) return false;
    this.db
      .query("INSERT OR REPLACE INTO outcomes (repo, workflow, job, sha, attempt, conclusion, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(o.repo, o.workflow, o.job, o.sha, o.attempt, o.conclusion, this.now());
    this.db.query("DELETE FROM outcomes WHERE at < ?").run(this.now() - OUTCOME_TTL_MS);
    const r = this.db
      .query("SELECT COUNT(DISTINCT conclusion) AS n FROM outcomes WHERE repo = ? AND workflow = ? AND job = ? AND sha = ?")
      .get(o.repo, o.workflow, o.job, o.sha) as Row;
    return r.n > 1;
  }

  /** Jobs that failed and passed on the same commit, most flaky first. */
  listFlaky(): FlakyJob[] {
    return this.db
      .query(
        // SQLite: with a single MAX(), the bare `sha` comes from the row holding that max (the latest flake).
        `SELECT repo, workflow, job, COUNT(*) AS commits, MAX(last) AS lastAt, sha AS lastSha FROM (
           SELECT repo, workflow, job, sha, MAX(at) AS last FROM outcomes GROUP BY repo, workflow, job, sha
           HAVING SUM(conclusion = 'failure') > 0 AND SUM(conclusion = 'success') > 0)
         GROUP BY repo, workflow, job ORDER BY commits DESC, lastAt DESC`,
      )
      .all() as FlakyJob[];
  }

  // ---- step timings (#40) ----
  recordSteps(key: { repo: string; workflow: string; job: string }, steps: { name: string; seconds: number }[]): void {
    const q = this.db.query("INSERT INTO step_timings (repo, workflow, job, step, seconds, at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const s of steps) q.run(key.repo, key.workflow, key.job, s.name, s.seconds, this.now());
    this.db.query("DELETE FROM step_timings WHERE at < ?").run(this.now() - STEP_TTL_MS);
  }

  listStepTimings(since: number): StepTiming[] {
    return this.db.query("SELECT repo, workflow, job, step, seconds, at FROM step_timings WHERE at >= ?").all(since) as StepTiming[];
  }

  // ---- jobs ----
  addJob(j: Omit<JobRecord, "id">): JobRecord {
    const r = this.db
      .query(
        "INSERT INTO jobs (target, job_name, profile, runner, started_at, finished_at, duration_sec, status, exit_code, log, cleanup, resources, phases) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
      )
      .get(j.target, j.jobName, j.profile, j.runner, j.startedAt, j.finishedAt, j.durationSec, j.status, j.exitCode, j.log, j.cleanup ? JSON.stringify(j.cleanup) : null, j.resources ? JSON.stringify(j.resources) : null, j.phases ? JSON.stringify(j.phases) : null) as Row;
    this.db.query("DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY id DESC LIMIT ?)").run(JOB_HISTORY_LIMIT);
    // Usage outlives the capped job history: one row per UTC day, target and profile.
    this.db
      .query("INSERT INTO usage (day, target, profile, jobs, seconds) VALUES (?, ?, ?, 1, ?) ON CONFLICT(day, target, profile) DO UPDATE SET jobs = jobs + 1, seconds = seconds + excluded.seconds")
      .run(utcDay(j.finishedAt), j.target, j.profile, j.durationSec);
    return toJob(r);
  }

  /** Distinct (target, job, profile) combinations in the job history (#54). */
  jobGroups(): { target: string; job: string; profile: string }[] {
    return this.db.query("SELECT DISTINCT target, job_name AS job, profile FROM jobs").all() as { target: string; job: string; profile: string }[];
  }

  /** The same job's recent runs, newest first, for resource estimation (#92). */
  jobHistory(target: string, jobName: string, limit = 10): JobRecord[] {
    return (this.db.query("SELECT * FROM jobs WHERE target = ? AND job_name = ? ORDER BY id DESC LIMIT ?").all(target, jobName, limit) as Row[]).map(toJob);
  }

  /** Runner-seconds a target used on the UTC day containing `at`. */
  usageSeconds(target: string, at: number): number {
    return (this.db.query("SELECT COALESCE(SUM(seconds), 0) AS s FROM usage WHERE target = ? AND day = ?").get(target, utcDay(at)) as Row).s;
  }

  /** Usage per day, target and profile since the UTC day containing `since`, newest first. */
  listUsage(since: number): UsageRow[] {
    return this.db.query("SELECT day, target, profile, jobs, seconds FROM usage WHERE day >= ? ORDER BY day DESC, target, profile").all(utcDay(since)) as UsageRow[];
  }

  listJobs(limit = 100): Omit<JobRecord, "log">[] {
    return (this.db.query("SELECT * FROM jobs ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => {
      const { log: _log, ...rest } = toJob(r);
      return rest;
    });
  }

  getJob(id: number): JobRecord | null {
    const r = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as Row | null;
    return r ? toJob(r) : null;
  }
}
