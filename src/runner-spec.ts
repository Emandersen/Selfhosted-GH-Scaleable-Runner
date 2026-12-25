import type { ResourceLimits } from "./types.ts";
import { shellSplit } from "./shared.ts";

export interface RunnerPaths {
  name: string;
  /** Isolated tmp dir on the host: $HOST_TMP_DIR/<name>/tmp */
  hostTmp: string;
  /** Per-runner copy of actions-runner on the host. */
  hostRunnerDir: string;
  hostDataDir: string;
}

export interface RunnerSpec extends RunnerPaths {
  image: string;
  kind: "standby" | "active";
  profileId: number;
  entrypoint: string;
  extraFlags: string;
  limits?: ResourceLimits;
  /** Untrusted code: no docker socket, no docker wrapper, no shared host caches. */
  isolated?: boolean;
  /** Extra container environment (e.g. ACTIONS_RESULTS_URL for the LAN cache, #21). */
  env?: Record<string, string>;
  /** docker --add-host entries (`name:ip`). */
  addHosts?: string[];
  /** The host's hostname: host-network runners inherit it, so it must resolve locally or every sudo stalls on DNS. */
  hostName?: string;
  /** Mounted over /etc/resolv.conf (egress audit, #61). */
  resolvConf?: string;
}

/** docker run flags for a profile's resource limits. */
export function limitFlags(l: ResourceLimits = {}): string[] {
  return [
    ...(l.cpus ? ["--cpus", l.cpus] : []),
    ...(l.memory ? ["--memory", l.memory, "--memory-swap", l.memory] : []),
    ...(l.pidsLimit ? ["--pids-limit", String(l.pidsLimit)] : []),
    ...(l.gpus ? ["--gpus", l.gpus] : []),
    ...(l.shmSize ? ["--shm-size", l.shmSize] : []),
  ];
}

export const CONTAINER_RUNNER_DIR = "/workspace/actions-runner";
const SHARED_TOOLCACHE = "/opt/hostedtoolcache-shared";

/** Builds `docker run` args. JIT config is never passed via env (see .jit handoff). */
export function buildRunArgs(s: RunnerSpec): string[] {
  const cache = `${s.hostDataDir}/.cache`;
  const hooks = `${s.hostDataDir}/hooks`;
  // Per-runner tool cache next to its tmp dir; the shared one is only linked from and promoted into.
  const toolcache = `${s.hostTmp.replace(/\/[^/]*$/, "")}/toolcache`;
  const pathMap = [
    `${CONTAINER_RUNNER_DIR}=${s.hostRunnerDir}`,
    `/tmp=${s.hostTmp}`,
    ...(s.isolated ? [] : [`/opt/hostedtoolcache=${toolcache}`, `${SHARED_TOOLCACHE}=${cache}/toolcache`]),
  ].join(";");
  const env: Record<string, string> = {
    RUNNER_HOST_TMP: s.hostTmp,
    RUNNER_CONTAINER_NAME: s.name,
    GHAAR_PATH_MAP: pathMap,
    ACTIONS_RUNNER_HOOK_JOB_COMPLETED: "/hooks/cleanup-tmp.sh",
    RUNNER_ALLOW_RUNASROOT: "1",
    RUNNER_TOOL_CACHE: "/opt/hostedtoolcache",
    ...(s.isolated ? {} : { GHAAR_SHARED_TOOLCACHE: SHARED_TOOLCACHE }),
    COMPOSER_CACHE_DIR: "/cache/pkg/composer",
    npm_config_cache: "/cache/pkg/npm",
    PIP_CACHE_DIR: "/cache/pkg/pip",
    GOMODCACHE: "/cache/pkg/go",
  };
  if (s.entrypoint) env.RUNNER_ENTRYPOINT = s.entrypoint;
  Object.assign(env, s.env);
  const siblingLimits = limitFlags(s.limits);
  if (siblingLimits.length && !s.isolated) env.GHAAR_SIBLING_LIMITS = siblingLimits.join(" ");
  const volumes = [
    `${s.hostTmp}:/tmp`,
    `${s.hostTmp}:${s.hostTmp}`,
    `${s.hostRunnerDir}:${CONTAINER_RUNNER_DIR}`,
    ...(s.isolated
      ? []
      : [
          `${toolcache}:/opt/hostedtoolcache`,
          `${cache}/toolcache:${SHARED_TOOLCACHE}`,
          `${cache}/pkg:/cache/pkg`,
          "/var/run/docker.sock:/var/run/docker.sock",
          `${hooks}/docker-tmp-wrapper.sh:/usr/local/bin/docker:ro`,
        ]),
    ...(s.resolvConf ? [`${s.resolvConf}:/etc/resolv.conf:ro`] : []),
    `${hooks}/cleanup-tmp.sh:/hooks/cleanup-tmp.sh:ro`,
    `${hooks}/runner-entrypoint.sh:/hooks/runner-entrypoint.sh:ro`,
  ];
  return [
    "-d",
    "--name",
    s.name,
    "--label",
    "ghaar.managed=1",
    "--label",
    `ghaar.kind=${s.kind}`,
    "--label",
    `ghaar.profile=${s.profileId}`,
    ...volumes.flatMap((v) => ["-v", v]),
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...limitFlags(s.limits),
    // Like GitHub-hosted runners, steps reach published service/sibling ports on localhost.
    ...(s.isolated ? [] : ["--network", "host"]),
    ...(!s.isolated && s.hostName ? ["--add-host", `${s.hostName}:127.0.0.1`] : []),
    ...(s.addHosts ?? []).flatMap((h) => ["--add-host", h]),
    ...shellSplit(s.extraFlags),
    "--entrypoint",
    "/bin/bash",
    s.image,
    "/hooks/runner-entrypoint.sh",
  ];
}

// ---------- label-based sizing (#53) ----------
const SIZED = /^(?:cpu-(\d{1,3})|mem-(\d{1,4})g)$/i;

/** Most a sized label may ask for on a profile: its own caps, never more than the machine. */
export interface SizeCaps {
  cpus: number;
  memoryGb: number;
}

/** Splits `cpu-<n>` / `mem-<n>g` off a job's labels when sizing is on; off, nothing is special. */
export function splitSized(labels: string[], enabled: boolean): { rest: string[]; sized: string[] } {
  if (!enabled) return { rest: labels, sized: [] };
  return { rest: labels.filter((l) => !SIZED.test(l)), sized: labels.filter((l) => SIZED.test(l)).map((l) => l.toLowerCase()) };
}

/** The profile's limits with the sized labels applied, or why the request is refused (over the cap, or ambiguous). */
export function sizedLimits(sized: string[], base: ResourceLimits, caps: SizeCaps): { limits: ResourceLimits } | { error: string } {
  const out: ResourceLimits = { ...base };
  let cpu: number | null = null;
  let mem: number | null = null;
  for (const l of sized) {
    const m = SIZED.exec(l)!;
    if (m[1]) {
      if (cpu !== null) return { error: `conflicting cpu labels (${sized.join(", ")})` };
      cpu = Number(m[1]);
    } else {
      if (mem !== null) return { error: `conflicting mem labels (${sized.join(", ")})` };
      mem = Number(m[2]);
    }
  }
  if (cpu !== null) {
    if (cpu < 1 || cpu > caps.cpus) return { error: `cpu-${cpu} is above this profile's cap of ${caps.cpus} CPUs` };
    out.cpus = String(cpu);
  }
  if (mem !== null) {
    if (mem < 1 || mem > caps.memoryGb) return { error: `mem-${mem}g is above this profile's cap of ${caps.memoryGb} GB` };
    out.memory = `${mem}g`;
  }
  return { limits: out };
}
