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
  /** Storage probe (injectable for tests); defaults to probeStorage via a helper container. */
  storage?: (paths: { label: string; path: string }[]) => Promise<StorageFinding[] | null>;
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
    const parsed = info.code === 0 ? (JSON.parse(info.stdout) as { SecurityOptions?: string[]; CgroupVersion?: string; DockerRootDir?: string }) : {};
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
    checks.push(...(await storageCheckList(d, parsed.DockerRootDir)));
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

// ---------- storage health (#84) ----------

async function storageCheckList(d: Pick<DoctorDeps, "cfg" | "exec" | "storage">, dockerRoot: string | undefined): Promise<Check[]> {
  const paths = [
    ...(dockerRoot ? [{ label: "docker data-root", path: dockerRoot }] : []),
    { label: "data dir", path: d.cfg.hostDataDir },
    { label: "tmp dir", path: d.cfg.hostTmpDir },
  ];
  const findings = await (d.storage ?? probeStorage.bind(null, d.exec, d.cfg.dockerBin, d.cfg.agentImage))(paths);
  return findings ? storageChecks(findings) : [];
}

/** Startup: runs the storage checks once, keeps them for /api/status and logs each warning. */
export async function reportStorage(d: Pick<DoctorDeps, "cfg" | "exec" | "storage">, sink: { checks: Check[] }, log: (line: string) => void): Promise<void> {
  const info = await d.exec.run([d.cfg.dockerBin, "info", "--format", "{{.DockerRootDir}}"]);
  sink.checks = await storageCheckList(d, info.code === 0 ? info.stdout.trim() : undefined);
  for (const c of sink.checks.filter((x) => x.status !== "ok")) log(`[ghaar] ${c.name}: ${c.detail} Fix: ${c.fix}`);
}

export interface MountEntry {
  mountPoint: string;
  fstype: string;
  source: string;
  /** Per-mount and filesystem (super block) options, merged. */
  options: string[];
}

/** /proc/<pid>/mountinfo lines → entries (fields 5 and 6, then fstype/source/super options after " - "). */
export function parseMountinfo(text: string): MountEntry[] {
  return text
    .split("\n")
    .map((l) => l.split(" - "))
    .filter((p) => p.length === 2)
    .map(([pre, post]) => {
      const a = pre!.split(" ");
      const [fstype, source, superOpts] = post!.split(" ");
      return { mountPoint: a[4]!, fstype: fstype!, source: source!, options: [...a[5]!.split(","), ...(superOpts ?? "").split(",")] };
    });
}

export interface StorageFinding {
  label: string;
  path: string;
  mountPoint: string;
  fstype: string;
  device: string;
  rotational: boolean | null;
  compression: string | null;
}

/** Block device name for a mount source: /dev/sdb2 → sdb, /dev/nvme0n1p2 → nvme0n1 (when known to sysfs). */
function blockDevice(source: string, known: Record<string, boolean>): string {
  const name = source.replace(/^\/dev\//, "");
  if (name in known) return name;
  const base = name.replace(/p?\d+$/, "");
  return base in known ? base : name;
}

/** Which mount, device and options each path lives on (longest mount-point prefix wins). */
export function storageFindings(mounts: MountEntry[], rotational: Record<string, boolean>, paths: { label: string; path: string }[]): StorageFinding[] {
  return paths.map(({ label, path }) => {
    const m = mounts
      .filter((x) => path === x.mountPoint || path.startsWith(x.mountPoint.endsWith("/") ? x.mountPoint : `${x.mountPoint}/`))
      .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
    const device = m ? blockDevice(m.source, rotational) : "";
    const compression = m?.options.find((o) => /^compress(-force)?=/.test(o))?.split("=")[1] ?? null;
    return { label, path, mountPoint: m?.mountPoint ?? "?", fstype: m?.fstype ?? "?", device, rotational: device in rotational ? rotational[device]! : null, compression };
  });
}

/** zstd above level 3 or zlib cost a lot of CPU per write. */
function heavyCompression(c: string | null): boolean {
  if (!c) return false;
  const [algo, level] = c.split(":");
  return algo === "zlib" || (algo === "zstd" && Number(level ?? 3) > 3);
}

export function storageChecks(findings: StorageFinding[]): Check[] {
  return findings.map((f) => {
    const where = `${f.path} → ${f.device || "?"} (${f.fstype}${f.compression ? `, compress=${f.compression}` : ""})`;
    const issues: string[] = [];
    if (f.rotational) issues.push("a spinning disk");
    if (heavyCompression(f.compression)) issues.push(`heavy compression (${f.compression})`);
    if (!issues.length) return { name: `storage: ${f.label}`, status: "ok" as const, detail: where };
    return {
      name: `storage: ${f.label}`,
      status: "warn" as const,
      detail: `${where}: ${issues.join(" and ")}. Container starts, installs and image builds will be slow.`,
      fix: f.rotational
        ? "move Docker's data-root (/etc/docker/daemon.json) and GHAAR's data/tmp dirs to an SSD; or keep warm standby runners to hide the start time"
        : "lower it, e.g. mount with compress=zstd:1, or `btrfs property set <dir> compression none` for these dirs",
    };
  });
}

/**
 * Reads the host's mount table and disk types from a short-lived helper container (host PID namespace, so
 * /proc/1 is the host's init). Null when it can't run; the doctor then skips the storage checks.
 */
export async function probeStorage(exec: Exec, dockerBin: string, image: string, paths: { label: string; path: string }[]): Promise<StorageFinding[] | null> {
  const script = 'cat /proc/1/mountinfo; echo "-- rotational"; for d in /sys/block/*; do echo "$(basename "$d") $(cat "$d/queue/rotational")"; done';
  const r = await exec.run([dockerBin, "run", "--rm", "--pid", "host", "--network", "none", "--entrypoint", "sh", image, "-c", script]);
  if (r.code !== 0) return null;
  const [mi, rot = ""] = r.stdout.split("-- rotational\n");
  const rotational = Object.fromEntries(rot.split("\n").filter(Boolean).map((l) => [l.split(" ")[0]!, l.split(" ")[1] === "1"]));
  return storageFindings(parseMountinfo(mi!), rotational, paths);
}
