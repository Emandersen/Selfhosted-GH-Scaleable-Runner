import { existsSync, statfsSync } from "node:fs";
import type { Config } from "./config.ts";
import type { Exec } from "./exec.ts";
import type { FetchFn } from "./github.ts";
import { formatBytes } from "./shared.ts";

export interface Mount {
  Source: string;
  Destination: string;
}

export interface HostPaths {
  hostDataDir?: string;
  hostTmpDir?: string;
}

/**
 * Host paths from the orchestrator's own mounts: the source mounted at DATA_DIR is HOST_DATA_DIR, and the
 * mount whose source equals its destination (other than the docker socket) is HOST_TMP_DIR.
 */
export function pathsFromMounts(mounts: Mount[], dataDir: string): HostPaths {
  const data = mounts.find((m) => m.Destination === dataDir)?.Source;
  const tmp = mounts.find((m) => m.Source === m.Destination && m.Destination !== dataDir && !m.Destination.endsWith("docker.sock"))?.Source;
  return { ...(data ? { hostDataDir: data } : {}), ...(tmp ? { hostTmpDir: tmp } : {}) };
}

/** Inspects our own container (docker's default hostname is the container id). Null when not in a container. */
export async function detectHostPaths(exec: Exec, dockerBin: string, containerId: string, dataDir: string): Promise<HostPaths | null> {
  const r = await exec.run([dockerBin, "inspect", "--format", "{{json .Mounts}}", containerId]);
  if (r.code !== 0) return null;
  try {
    return pathsFromMounts(JSON.parse(r.stdout) as Mount[], dataDir);
  } catch {
    return null;
  }
}

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** One-line fix hint for warn/fail. */
  fix?: string;
}

export interface DoctorDeps {
  cfg: Config;
  exec: Exec;
  fetch: FetchFn;
  /** Result of detectHostPaths at startup (null: not running in a container). */
  detected: HostPaths | null;
  arch?: string;
  now?: () => number;
  freeBytes?: (dir: string) => number;
}

const GB = 1024 ** 3;

function diskFree(dir: string): number {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
}

/** Preflight checks for the install; every warn/fail carries a fix hint. */
export async function runDoctor(d: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [];
  const now = d.now ?? Date.now;
  const docker = d.cfg.dockerBin;

  const ver = await d.exec.run([docker, "version", "--format", "{{.Server.Version}}"]);
  if (ver.code !== 0) {
    checks.push({ name: "docker daemon", status: "fail", detail: ver.stderr.trim() || "unreachable", fix: "mount /var/run/docker.sock into the orchestrator" });
  } else {
    checks.push({ name: "docker daemon", status: "ok", detail: `Docker ${ver.stdout.trim()}` });
    const info = await d.exec.run([docker, "info", "--format", "{{json .}}"]);
    const parsed = info.code === 0 ? (JSON.parse(info.stdout) as { SecurityOptions?: string[]; CgroupVersion?: string }) : {};
    const rootless = (parsed.SecurityOptions ?? []).some((o) => /rootless|userns/.test(o));
    checks.push(
      rootless
        ? { name: "docker mode", status: "warn", detail: "rootless / user-namespaced daemon", fix: "bind-mount ownership differs; prefer a rootful daemon for runner hosts" }
        : { name: "docker mode", status: "ok", detail: "rootful" },
    );
    checks.push(
      parsed.CgroupVersion === "1"
        ? { name: "cgroups", status: "warn", detail: "cgroup v1", fix: "some resource limits (e.g. pids) need cgroup v2" }
        : { name: "cgroups", status: "ok", detail: `cgroup v${parsed.CgroupVersion ?? "?"}` },
    );
  }

  const free = (d.freeBytes ?? diskFree)(d.cfg.dataDir);
  checks.push(
    free < 2 * GB
      ? { name: "disk space", status: "fail", detail: `${formatBytes(free)} free in ${d.cfg.dataDir}`, fix: "runner images and caches need at least 10 GB" }
      : free < 10 * GB
        ? { name: "disk space", status: "warn", detail: `${formatBytes(free)} free in ${d.cfg.dataDir}`, fix: "runner images and caches need at least 10 GB" }
        : { name: "disk space", status: "ok", detail: `${formatBytes(free)} free` },
  );

  const arch = d.arch ?? process.arch;
  checks.push(
    arch === "x64"
      ? { name: "architecture", status: "ok", detail: "x64" }
      : { name: "architecture", status: "warn", detail: arch, fix: "only linux-x64 runners are downloaded so far (see issue #45)" },
  );

  try {
    const res = await d.fetch("https://api.github.com/zen", { headers: { "User-Agent": "ghaar" } });
    const skew = Math.abs(Date.parse(res.headers.get("date") ?? "") - now());
    checks.push({ name: "github reachable", status: "ok", detail: `api.github.com HTTP ${res.status}` });
    checks.push(
      !Number.isFinite(skew)
        ? { name: "clock", status: "warn", detail: "GitHub sent no Date header" }
        : skew > 5 * 60_000
          ? { name: "clock", status: "fail", detail: `${Math.round(skew / 1000)}s off GitHub's clock`, fix: "enable NTP on the host; GitHub App tokens are rejected beyond a few minutes of skew" }
          : skew > 30_000
            ? { name: "clock", status: "warn", detail: `${Math.round(skew / 1000)}s off GitHub's clock`, fix: "enable NTP on the host" }
            : { name: "clock", status: "ok", detail: `${Math.round(skew / 1000)}s skew` },
    );
  } catch (e) {
    checks.push({ name: "github reachable", status: "fail", detail: (e as Error).message, fix: "allow outbound HTTPS to api.github.com" });
  }

  if (!d.detected) {
    checks.push({ name: "host paths", status: "warn", detail: "not running in a container (or can't inspect it)", fix: "make sure HOST_DATA_DIR and HOST_TMP_DIR are host paths" });
  } else {
    const bad = (["hostDataDir", "hostTmpDir"] as const).filter((k) => d.detected![k] && d.detected![k] !== d.cfg[k]);
    checks.push(
      bad.length
        ? { name: "host paths", status: "fail", detail: bad.map((k) => `${k} is ${d.cfg[k]} but the mount is ${d.detected![k]}`).join("; "), fix: "unset HOST_DATA_DIR/HOST_TMP_DIR to use the detected mounts" }
        : { name: "host paths", status: "ok", detail: `data ${d.cfg.hostDataDir}, tmp ${d.cfg.hostTmpDir}` },
    );
  }
  checks.push(
    existsSync(d.cfg.hostTmpDir)
      ? { name: "tmp mount", status: "ok", detail: `${d.cfg.hostTmpDir} is mounted at the same path` }
      : { name: "tmp mount", status: "fail", detail: `${d.cfg.hostTmpDir} doesn't exist inside the orchestrator`, fix: `mount ${d.cfg.hostTmpDir}:${d.cfg.hostTmpDir}` },
  );
  return checks;
}
