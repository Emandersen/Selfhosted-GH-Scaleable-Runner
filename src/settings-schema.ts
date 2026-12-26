/**
 * The one list of GHAAR's settings: env var, type, validation, whether the UI can change it, and how the
 * Settings page labels it. Env parsing (config.ts / main.ts), API validation (Store.updateSettings), the
 * Settings form and .env.example are all checked against this list.
 */
import { parseWindows } from "./maintenance.ts";
import { parseRoleMap } from "./auth.ts";
import { parseSlo } from "./slo.ts";
import { parseQuiet, parseRoutes } from "./notify.ts";

export type SettingType = "int" | "string" | "secret" | "bool";

export interface SettingDef {
  /** Settings key (editable) or Config key (env-only). */
  key: string;
  env: string;
  type: SettingType;
  min?: number;
  /** Changeable in the UI at runtime; otherwise env-only and needs a restart. */
  editable: boolean;
  hint?: string;
  placeholder?: string;
  /** Not a controller setting: plumbing the image sets itself, or an agent-side variable (`ghaar agent`). Not in .env.example or the Settings page. */
  internal?: boolean;
  /** Extra check for string settings; throws a readable error. */
  validate?: (v: string) => void;
}

function hhmm(v: string): void {
  if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error("prepullAt must be HH:MM (UTC) or blank");
}

/** Blank, or an origin like http://127.0.0.1:18080 (no path, query or credentials). */
function origin(v: string): void {
  if (!v) return;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error("localCacheUrl must be a URL like http://127.0.0.1:18080");
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || u.pathname !== "/") throw new Error("localCacheUrl must be just scheme://host:port, e.g. http://127.0.0.1:18080");
  // Runners map <token>.ghaar-cache to this host in /etc/hosts, which needs an address, not a name.
  if (!/^(\d{1,3}\.){3}\d{1,3}$|^\[[0-9a-f:]+\]$/i.test(u.hostname)) throw new Error("localCacheUrl must use an IP address (runners map a per-runner host name to it), e.g. http://127.0.0.1:18080");
}

/** Blank or an http(s) URL. */
function httpUrl(key: string): (v: string) => void {
  return (v) => {
    if (v && !/^https?:\/\/[^\s]+$/.test(v)) throw new Error(`${key} must be an http(s) URL`);
  };
}

function price(v: string): void {
  if (!/^\d+(\.\d+)?$/.test(v)) throw new Error("hostedPricePerMinute must be a number like 0.008");
}

export const SETTINGS: SettingDef[] = [
  { key: "globalMaxRunners", env: "GLOBAL_MAX_RUNNERS", type: "int", min: 1, editable: true, hint: "hard cap on active + standby runners" },
  { key: "pollInterval", env: "POLL_INTERVAL", type: "int", min: 1, editable: true, hint: "seconds between polls (30s safety net while webhooks arrive)" },
  { key: "cacheTtlDays", env: "CACHE_TTL_DAYS", type: "int", min: 0, editable: true, hint: "0 disables the docker-commit cache" },
  { key: "webhookSecret", env: "WEBHOOK_SECRET", type: "secret", editable: true, hint: "enables POST /api/webhooks/github" },
  { key: "discordWebhook", env: "DISCORD_WEBHOOK", type: "string", editable: true, placeholder: "https://discord.com/api/webhooks/…" },
  { key: "ntfyUrl", env: "NTFY_URL", type: "string", editable: true, placeholder: "https://ntfy.sh/my-topic" },
  { key: "slackWebhook", env: "SLACK_WEBHOOK", type: "string", editable: true, placeholder: "https://hooks.slack.com/services/…", validate: httpUrl("slackWebhook") },
  { key: "queueWaitSlo", env: "QUEUE_WAIT_SLO", type: "string", editable: true, placeholder: "p95 < 60s over 15m", hint: "alert when jobs wait longer than this (at most once an hour) and once when it's well under again; blank = off", validate: (v) => void parseSlo(v) },
  { key: "autoAddNewRepos", env: "AUTO_ADD_NEW_REPOS", type: "bool", editable: true, hint: "serve repos newly granted to the GitHub App automatically" },
  { key: "maintenanceWindows", env: "MAINTENANCE_WINDOWS", type: "string", editable: true, placeholder: "Sun 03:00-05:00; Mon-Fri 23:30-00:15", hint: "UTC; drains before each window and resumes after", validate: parseWindows },
  { key: "maintenanceLeadMinutes", env: "MAINTENANCE_LEAD_MINUTES", type: "int", min: 0, editable: true, hint: "stop taking new jobs this many minutes before a window" },
  { key: "hostedPricePerMinute", env: "HOSTED_PRICE_PER_MINUTE", type: "string", editable: true, hint: "USD per minute of the GitHub-hosted runner your jobs would otherwise use, for the usage report", validate: price },
  { key: "prepullAt", env: "PREPULL_AT", type: "string", editable: true, placeholder: "04:00", hint: "UTC time to pull every profile's image daily, so the first job of the day doesn't wait; blank = off", validate: hhmm },
  { key: "localCacheUrl", env: "LOCAL_CACHE_URL", type: "string", editable: true, placeholder: "http://127.0.0.1:18080", hint: "serve actions/cache from this controller: the URL runners on this host reach GHAAR at (its published port); blank = GitHub's cache", validate: origin },
  { key: "localCacheMaxGb", env: "LOCAL_CACHE_MAX_GB", type: "int", min: 1, editable: true, hint: "LAN cache size cap; least recently used entries are evicted" },
  { key: "alertRoutes", env: "ALERT_ROUTES", type: "string", editable: true, placeholder: "error = discord, ntfy; acme/* warning = slack", hint: "which channels get which alerts: severity and/or target glob = channels; first match wins; blank = every channel", validate: (v) => void parseRoutes(v) },
  { key: "alertQuietHours", env: "ALERT_QUIET_HOURS", type: "string", editable: true, placeholder: "22:00-07:00", hint: "UTC; only errors are sent meanwhile", validate: (v) => void parseQuiet(v) },
  { key: "proxmoxUrl", env: "PROXMOX_URL", type: "string", editable: true, placeholder: "https://pve.lan:8006", hint: "elastic VM nodes (#91): Proxmox API; GHAAR clones a template VM when no node has room and destroys it when idle", validate: origin },
  { key: "proxmoxTokenId", env: "PROXMOX_TOKEN_ID", type: "string", editable: true, placeholder: "ghaar@pve!runners", hint: "API token id (needs VM.Clone, VM.Config.*, VM.PowerMgmt, VM.Monitor, VM.Allocate, Datastore.AllocateSpace)" },
  { key: "proxmoxSecret", env: "PROXMOX_SECRET", type: "secret", editable: true, hint: "API token secret" },
  { key: "proxmoxNode", env: "PROXMOX_NODE", type: "string", editable: true, placeholder: "pve", hint: "Proxmox node the VMs are created on" },
  { key: "proxmoxTemplate", env: "PROXMOX_TEMPLATE", type: "int", min: 0, editable: true, hint: "VM id of the template (Docker + qemu-guest-agent installed)" },
  { key: "proxmoxMaxVms", env: "PROXMOX_MAX_VMS", type: "int", min: 0, editable: true, hint: "most VMs at once; 0 = off" },
  { key: "proxmoxIdleMinutes", env: "PROXMOX_IDLE_MINUTES", type: "int", min: 1, editable: true, hint: "destroy a VM after it ran nothing for this long" },
  { key: "proxmoxJoinUrl", env: "PROXMOX_JOIN_URL", type: "string", editable: true, placeholder: "https://ghaar.lan:8443", hint: "the URL VMs reach this controller's agent endpoint at", validate: origin },
  { key: "githubRoleMap", env: "GITHUB_ROLE_MAP", type: "string", editable: true, placeholder: "alice=admin, acme/sre=operator, acme=viewer", hint: "who may sign in with GitHub and as what: login, org or org/team = viewer | operator | admin; everyone else is refused", validate: (v) => void parseRoleMap(v) },
  { key: "sizedLabels", env: "SIZED_LABELS", type: "bool", editable: true, hint: "jobs may size their runner with labels: runs-on: [self-hosted-autoscale, cpu-4, mem-8g] (within each profile's caps)" },
  { key: "diskLowPct", env: "DISK_LOW_PCT", type: "int", min: 1, editable: true, hint: "free-space % below which GHAAR prunes (dangling images, stopped runners, build cache, oldest unused cache images)" },
  { key: "diskHighPct", env: "DISK_HIGH_PCT", type: "int", min: 1, editable: true, hint: "…and stops pruning once free space is back above this %" },
  { key: "diskPruneBuildCache", env: "DISK_PRUNE_BUILD_CACHE", type: "bool", editable: true, hint: "also prune Docker's build cache when disk is low (host-wide: affects builds outside GHAAR too)" },
  { key: "egressAlertNew", env: "EGRESS_ALERT_NEW", type: "bool", editable: true, hint: "alert when an egress-audited repo looks up a domain it never contacted before" },
  { key: "scanAlertNew", env: "SCAN_ALERT_NEW", type: "bool", editable: true, hint: "alert when the daily workflow risk scan finds something new (script injection, self-hosted in a public repo, …)" },
  { key: "rateAlertPct", env: "RATE_ALERT_PCT", type: "int", min: 1, editable: true, hint: "alert when a credential has less than this % of its GitHub API quota left (polling also slows below 20%)" },
  { key: "diskCriticalPct", env: "DISK_CRITICAL_PCT", type: "int", min: 0, editable: true, hint: "below this % free the controller starts no new runners and alerts; 0 = never" },
  { key: "publicBadge", env: "PUBLIC_BADGE", type: "bool", editable: true, hint: "serve /badge.svg (busy/total runners) without signing in" },

  { key: "minStandbyRunners", env: "MIN_STANDBY_RUNNERS", type: "int", min: 0, editable: false, hint: "warm runners for the universal profile (initial value; then edit the profile)" },
  { key: "maxJobMinutes", env: "MAX_JOB_MINUTES", type: "int", min: 1, editable: false, hint: "default watchdog timeout (per profile afterwards)" },
  { key: "defaultImage", env: "DEFAULT_IMAGE", type: "string", editable: false, hint: "image for profiles that leave it blank" },
  { key: "hostDataDir", env: "HOST_DATA_DIR", type: "string", editable: false, hint: "detected from the /data mount if unset" },
  { key: "hostTmpDir", env: "HOST_TMP_DIR", type: "string", editable: false, hint: "detected from the identical-path mount if unset" },
  { key: "secretKey", env: "SECRET_KEY", type: "secret", editable: false, hint: "PAT/app-key encryption key; generated into /data/.secret if unset" },
  { key: "adminPassword", env: "ADMIN_PASSWORD", type: "secret", editable: false, hint: "skips the first-boot password screen" },
  { key: "metricsToken", env: "METRICS_TOKEN", type: "secret", editable: false, hint: "bearer token for Prometheus to scrape /metrics" },
  { key: "agentImage", env: "AGENT_IMAGE", type: "string", editable: false, hint: "image remote nodes run (used in the join command)" },
  { key: "agentTlsFingerprint", env: "AGENT_TLS_FINGERPRINT", type: "string", editable: false, hint: "SHA-256 fingerprint of the controller's TLS certificate; join commands then pin it (--tls-fingerprint)" },
  { key: "agentJoinUrl", env: "GHAAR_JOIN_URL", type: "string", editable: false, internal: true, hint: "agent: controller URL (or --join)" },
  { key: "agentJoinToken", env: "GHAAR_JOIN_TOKEN", type: "secret", editable: false, internal: true, hint: "agent: one-time join token (or --token)" },
  { key: "agentTlsPin", env: "GHAAR_TLS_FINGERPRINT", type: "string", editable: false, internal: true, hint: "agent: controller TLS certificate fingerprint to pin (or --tls-fingerprint)" },
  { key: "agentInsecure", env: "GHAAR_AGENT_INSECURE", type: "bool", editable: false, internal: true, hint: "agent: allow ws:// to a public controller address (or --insecure)" },
  { key: "agentAllowedFlags", env: "GHAAR_AGENT_ALLOWED_FLAGS", type: "string", editable: false, internal: true, hint: "agent: comma-separated docker run flags profiles may use on this node" },
  { key: "port", env: "PORT", type: "int", min: 0, editable: false, internal: true },
  { key: "dataDir", env: "DATA_DIR", type: "string", editable: false, internal: true },
  { key: "dockerBin", env: "DOCKER_BIN", type: "string", editable: false, internal: true },
  { key: "hooksSourceDir", env: "HOOKS_DIR", type: "string", editable: false, internal: true },
  { key: "wipeImage", env: "WIPE_IMAGE", type: "string", editable: false, internal: true },
];

/** Validates a UI/API value for an editable setting and returns its stored form. */
export function storedValue(def: SettingDef, v: unknown): string {
  if (def.type === "bool") return String(v === true || v === "true");
  if (def.type === "int") {
    const n = Number(v);
    if (!Number.isFinite(n) || n < (def.min ?? 0)) throw new Error(`invalid ${def.key}`);
    return String(Math.floor(n));
  }
  def.validate?.(String(v));
  return String(v);
}
