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

/** Builds `docker run` args. JIT config is never passed via env (see .jit handoff). */
export function buildRunArgs(s: RunnerSpec): string[] {
  const cache = `${s.hostDataDir}/.cache`;
  const hooks = `${s.hostDataDir}/hooks`;
  const pathMap = [
    `${CONTAINER_RUNNER_DIR}=${s.hostRunnerDir}`,
    `/tmp=${s.hostTmp}`,
    ...(s.isolated ? [] : [`/opt/hostedtoolcache=${cache}/toolcache`]),
  ].join(";");
  const env: Record<string, string> = {
    RUNNER_HOST_TMP: s.hostTmp,
    RUNNER_CONTAINER_NAME: s.name,
    GHAAR_PATH_MAP: pathMap,
    ACTIONS_RUNNER_HOOK_JOB_COMPLETED: "/hooks/cleanup-tmp.sh",
    RUNNER_ALLOW_RUNASROOT: "1",
    RUNNER_TOOL_CACHE: "/opt/hostedtoolcache",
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
          `${cache}/toolcache:/opt/hostedtoolcache`,
          `${cache}/pkg:/cache/pkg`,
          "/var/run/docker.sock:/var/run/docker.sock",
          `${hooks}/docker-tmp-wrapper.sh:/usr/local/bin/docker:ro`,
        ]),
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
    ...(s.addHosts ?? []).flatMap((h) => ["--add-host", h]),
    ...shellSplit(s.extraFlags),
    "--entrypoint",
    "/bin/bash",
    s.image,
    "/hooks/runner-entrypoint.sh",
  ];
}
