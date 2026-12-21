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

  async reapSiblings(parent: string): Promise<string[]> {
    const names = await this.ps([`label=ghaar.parent=${parent}`]);
    await this.rm(names);
    return names;
  }

  logs(name: string, onLine: (line: string) => void): StreamHandle {
    return this.exec.stream([this.bin, "logs", "-f", name], onLine);
  }

  async commit(name: string, ref: string): Promise<void> {
    await this.ok(["commit", name, ref]);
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

  /** Exited GHAAR runner containers (#60); never anything else. */
  stoppedRunners(): Promise<string[]> {
    return this.ps(["name=^ghaar-", "status=exited"]);
  }

  async rmi(ref: string): Promise<void> {
    await this.ok(["rmi", "-f", ref]);
  }
}
