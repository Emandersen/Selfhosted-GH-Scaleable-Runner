export interface Config {
  port: number;
  /** Data dir as seen by the orchestrator process. */
  dataDir: string;
  /** Same data dir as seen by the Docker host (for bind mounts). */
  hostDataDir: string;
  /** Tmp root; mounted at the identical path inside the orchestrator. */
  hostTmpDir: string;
  secretKey: string | undefined;
  adminPassword: string | undefined;
  defaultImage: string;
  globalMaxRunners: number;
  minStandbyRunners: number;
  pollInterval: number;
  cacheTtlDays: number;
  maxJobMinutes: number;
  dockerBin: string;
  hooksSourceDir: string;
  wipeImage: string;
  /** Bearer token for /metrics scrapers (signed-in sessions work without it). */
  metricsToken?: string;
  /** Image remote nodes run (shown in the join command). */
  agentImage: string;
  /** Controller certificate fingerprint put in join commands so agents pin it (#72). */
  agentTlsFingerprint: string;
}

function int(value: string | undefined, fallback: number, min = 0): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const dataDir = env.DATA_DIR || "/data";
  return {
    port: int(env.PORT, 8080, 0),
    dataDir,
    hostDataDir: env.HOST_DATA_DIR || dataDir,
    hostTmpDir: env.HOST_TMP_DIR || "/tmp/ghaar",
    secretKey: env.SECRET_KEY || undefined,
    adminPassword: env.ADMIN_PASSWORD || undefined,
    defaultImage: env.DEFAULT_IMAGE || "catthehacker/ubuntu:full-latest",
    globalMaxRunners: int(env.GLOBAL_MAX_RUNNERS, 4, 1),
    minStandbyRunners: int(env.MIN_STANDBY_RUNNERS, 1),
    pollInterval: int(env.POLL_INTERVAL, 3, 1),
    cacheTtlDays: int(env.CACHE_TTL_DAYS, 7),
    maxJobMinutes: int(env.MAX_JOB_MINUTES, 60, 1),
    dockerBin: env.DOCKER_BIN || "docker",
    hooksSourceDir: env.HOOKS_DIR || new URL("../hooks", import.meta.url).pathname,
    wipeImage: env.WIPE_IMAGE || "alpine:3",
    metricsToken: env.METRICS_TOKEN || undefined,
    agentImage: env.AGENT_IMAGE || "ghcr.io/emandersen/ghaar:latest",
    agentTlsFingerprint: env.AGENT_TLS_FINGERPRINT ?? "",
  };
}
