import type { Exec, StreamHandle } from "./exec.ts";

export interface CacheImage {
  ref: string;
  size: string;
  createdAt: number;
}

export class DockerError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export class Docker {
  private exec: Exec;
  private bin: string;

  constructor(exec: Exec, bin = "docker") {
    this.exec = exec;
    this.bin = bin;
  }

  private async ok(args: string[]): Promise<string> {
    const r = await this.exec.run([this.bin, ...args]);
    if (r.code !== 0) throw new DockerError(`docker ${args[0]} failed (${r.code}): ${r.stderr.trim()}`);
    return r.stdout.trim();
  }

  async run(args: string[]): Promise<string> {
    return this.ok(["run", ...args]);
  }

  /** Pulls an image (only changed layers are downloaded). */
  async pull(ref: string): Promise<void> {
    await this.ok(["pull", "-q", ref]);
  }

  /** Force-removes containers; ignores missing ones. */
  async rm(names: string[]): Promise<void> {
    if (names.length) await this.exec.run([this.bin, "rm", "-f", ...names]);
  }

  async wait(name: string): Promise<number> {
    const r = await this.exec.run([this.bin, "wait", name]);
    const code = Number.parseInt(r.stdout.trim(), 10);
    return r.code === 0 && Number.isFinite(code) ? code : -1;
  }

  /** True when the kernel OOM-killed the container (an infrastructure failure, not a failing test). */
  async oomKilled(name: string): Promise<boolean> {
    const r = await this.exec.run([this.bin, "inspect", "--format", "{{.State.OOMKilled}}", name]);
    return r.code === 0 && r.stdout.trim() === "true";
  }

  async ps(filters: string[]): Promise<string[]> {
    const out = await this.ok(["ps", "-a", "--format", "{{.Names}}", ...filters.flatMap((f) => ["--filter", f])]);
    return out ? out.split("\n") : [];
  }

  /** Running GHAAR runner containers with their profile and kind labels (#83: adopted after a restart). */
  async runningRunners(): Promise<{ name: string; profileId: number; kind: string }[]> {
    const out = await this.ok(["ps", "--filter", "label=ghaar.managed=1", "--filter", "status=running", "--format", '{{.Names}}\t{{.Label "ghaar.profile"}}\t{{.Label "ghaar.kind"}}']);
    return out
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .map(([name, profile, kind]) => ({ name: name!, profileId: Number(profile), kind: kind ?? "" }));
  }

  async reapSiblings(parent: string): Promise<string[]> {
    const names = await this.ps([`label=ghaar.parent=${parent}`]);
    await this.rm(names);
    return names;
  }

  logs(name: string, onLine: (line: string) => void): StreamHandle {
    return this.exec.stream([this.bin, "logs", "-f", name], onLine);
  }

  async commit(name: string, ref: string, labels: Record<string, string> = {}): Promise<void> {
    await this.ok(["commit", ...Object.entries(labels).flatMap(([k, v]) => ["--change", `LABEL ${k}=${v}`]), name, ref]);
  }

  /** `docker build` of a context dir; output lines go to onLine. Resolves with the exit code. */
  build(dir: string, tag: string, onLine: (line: string) => void): Promise<number> {
    return this.exec.stream([this.bin, "build", "--progress=plain", "-t", tag, dir], onLine).done;
  }

  async tag(src: string, ref: string): Promise<void> {
    await this.ok(["tag", src, ref]);
  }

  /** The image a container was created from. */
  async containerImage(name: string): Promise<string> {
    return (await this.ok(["inspect", "-f", "{{.Config.Image}}", name])).trim();
  }

  /** A label of an image, or null when the image or label is missing. */
  async imageLabel(ref: string, key: string): Promise<string | null> {
    const r = await this.exec.run([this.bin, "image", "inspect", "-f", `{{index .Config.Labels "${key}"}}`, ref]);
    const v = r.stdout.trim();
    return r.code === 0 && v && v !== "<no value>" ? v : null;
  }

  /**
   * Paths in an image whose names look like credentials, from a targeted find (no network). Much cheaper than
   * `docker diff`, which walks the whole filesystem: minutes for a 20 GB runner image on containerd.
   */
  async credentialScan(image: string): Promise<string[]> {
    const names = [".jit", ".credentials", ".credentials_rsaparams", ".runner", "config.json", ".git-credentials", ".npmrc", ".netrc", ".pypirc", "id_*", "credentials", "config", "hosts.yml"];
    const find = `find /root /home /etc /usr/local /opt -xdev -path /opt/hostedtoolcache -prune -o \\( ${names.map((n) => `-name '${n}'`).join(" -o ")} \\) -print 2>/dev/null; true`;
    // as root: as the image's own USER (e.g. 1001) find skips unreadable homes, and base/candidate scans differ
    const out = await this.ok(["run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "sh", image, "-c", find]);
    return out.split("\n").filter(Boolean);
  }

  /** Image creation time in ms, or null if the image does not exist. */
  async imageCreated(ref: string): Promise<number | null> {
    const r = await this.exec.run([this.bin, "image", "inspect", "--format", "{{.Created}}", ref]);
    if (r.code !== 0) return null;
    const t = Date.parse(r.stdout.trim());
    return Number.isFinite(t) ? t : null;
  }

  async listImages(reference: string): Promise<CacheImage[]> {
    const out = await this.ok(["image", "ls", "--filter", `reference=${reference}`, "--format", "{{json .}}"]);
    return out
      ? out.split("\n").map((line) => {
          const j = JSON.parse(line);
          return { ref: `${j.Repository}:${j.Tag}`, size: j.Size, createdAt: Date.parse(j.CreatedAt.replace(/ [A-Z]+$/, "")) };
        })
      : [];
  }

  /** Dangling (untagged, unreferenced) images that GHAAR made only (#60): never other software's. */
  async pruneDangling(): Promise<void> {
    await this.ok(["image", "prune", "-f", "--filter", "label=ghaar.managed=1"]);
  }

  async pruneBuildCache(): Promise<void> {
    await this.ok(["builder", "prune", "-f"]);
  }

  /** The runner (ghaar.parent label) a sibling container with this IP belongs to (#61). */
  async siblingOwner(ip: string): Promise<string | null> {
    const ids = await this.ok(["ps", "-q", "--filter", "label=ghaar.parent"]);
    if (!ids) return null;
    const out = await this.ok(["inspect", "--format", '{{index .Config.Labels "ghaar.parent"}}{{range .NetworkSettings.Networks}} {{.IPAddress}}{{end}}', ...ids.split("\n")]);
    for (const line of out.split("\n")) {
      const [parent, ...ips] = line.split(" ");
      if (ips.includes(ip)) return parent!;
    }
    return null;
  }

  /** Gateway of the default bridge: where sibling containers reach the egress resolver (#61). */
  async bridgeGateway(): Promise<string | null> {
    const r = await this.exec.run([this.bin, "network", "inspect", "bridge", "--format", "{{range .IPAM.Config}}{{.Gateway}}{{end}}"]);
    return r.code === 0 && /^\d+\.\d+\.\d+\.\d+$/.test(r.stdout.trim()) ? r.stdout.trim() : null;
  }

  /** Whether a container can resolve a name through `dns` (egress audit pre-flight, #61). */
  async probeDns(dns: string, image: string): Promise<boolean> {
    const r = await this.exec.run([this.bin, "run", "--rm", "--dns", dns, "--entrypoint", "timeout", image, "5", "getent", "hosts", "github.com"]);
    return r.code === 0;
  }

  /** Containers, networks and volumes still labelled ghaar.parent=<runner> (#62). */
  async leftovers(runner: string): Promise<{ containers: string[]; networks: string[]; volumes: string[] }> {
    const f = `label=ghaar.parent=${runner}`;
    const list = async (args: string[]) => {
      const out = await this.ok(args);
      return out ? out.split("\n") : [];
    };
    return {
      containers: await this.ps([f]),
      networks: await list(["network", "ls", "--filter", f, "--format", "{{.Name}}"]),
      volumes: await list(["volume", "ls", "--filter", f, "--format", "{{.Name}}"]),
    };
  }

  async removeLeftovers(kind: "containers" | "networks" | "volumes", names: string[]): Promise<void> {
    if (kind === "containers") return this.rm(names);
    await this.ok([kind === "networks" ? "network" : "volume", "rm", ...(kind === "volumes" ? ["-f"] : []), ...names]);
  }


  /** Exited GHAAR runner containers (#60); never anything else. */
  /** One `docker stats` sample (name, CPU %, memory) for the given containers. */
  async stats(names: string[]): Promise<string> {
    const r = await this.exec.run([this.bin, "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", ...names]);
    return r.code === 0 ? r.stdout : "";
  }

  stoppedRunners(): Promise<string[]> {
    return this.ps(["name=^ghaar-", "status=exited"]);
  }

  async rmi(ref: string): Promise<void> {
    await this.ok(["rmi", "-f", ref]);
  }
}
