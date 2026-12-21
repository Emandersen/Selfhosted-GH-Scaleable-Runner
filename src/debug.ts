/**
 * Debug mode (#20): keep a failed job's container around for N minutes and let a signed-in admin open a shell in it.
 *
 * A JIT runner container has already exited when its job fails, so it is committed to an image and a sleeping
 * container is started from it with the same mounts (the job's workspace lives on the host). Release or expiry
 * removes the debug container, the image, the original container and the runner directory.
 *
 * Security: a shell in a non-isolated runner can reach the docker socket, i.e. root on the host. Sessions exist only
 * when a profile opts in, terminals only attach to sessions created here (never an arbitrary container), and the
 * server only upgrades browser sessions with a same-origin check; every command line is audited.
 */
import type { Docker } from "./docker.ts";
import { randomId } from "./crypto.ts";

export interface DebugSession {
  id: string;
  /** The original runner container (stopped). */
  runner: string;
  /** The sleeping container the terminal attaches to. */
  container: string;
  image: string;
  target: string;
  jobName: string;
  createdAt: number;
  expiresAt: number;
}

/** A running interactive process (the shell). */
export interface Pty {
  write(s: string): void;
  kill(): void;
  done: Promise<number>;
}

export type SpawnPty = (cmd: string[], onOutput: (chunk: string) => void) => Pty;

/** Bun.spawn with piped stdin; stdout and stderr are both forwarded. */
export const spawnPty: SpawnPty = (cmd, onOutput) => {
  const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    const reader = s.getReader();
    for (let c = await reader.read(); !c.done; c = await reader.read()) onOutput(dec.decode(c.value, { stream: true }));
  };
  const done = Promise.all([pump(proc.stdout), pump(proc.stderr)]).then(() => proc.exited);
  return {
    write: (s) => {
      proc.stdin.write(s);
      proc.stdin.flush();
    },
    kill: () => proc.kill(),
    done,
  };
};

export interface DebugDeps {
  docker: Docker;
  dockerBin: string;
  /** Removes the runner's host directories once the session ends. */
  cleanup: (runner: string) => Promise<void>;
  log: (line: string) => void;
  spawn?: SpawnPty;
  now?: () => number;
}

/** Longest a session may be kept, whatever the profile says. */
export const MAX_DEBUG_MINUTES = 240;
const ID_RE = /^[a-f0-9]{8,64}$/;

export class DebugSessions {
  private sessions = new Map<string, DebugSession>();
  private now: () => number;
  private spawn: SpawnPty;

  constructor(private d: DebugDeps) {
    this.now = d.now ?? Date.now;
    this.spawn = d.spawn ?? spawnPty;
  }

  list(): DebugSession[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): DebugSession | null {
    return ID_RE.test(id) ? (this.sessions.get(id) ?? null) : null;
  }

  /** Commits the stopped runner and starts a sleeping copy with its mounts. Null (and logged) if docker refuses. */
  async keep(runner: string, minutes: number, target: string, jobName: string): Promise<DebugSession | null> {
    const mins = Math.min(Math.max(1, Math.floor(minutes)), MAX_DEBUG_MINUTES);
    const id = randomId(8);
    const s: DebugSession = {
      id,
      runner,
      container: `ghaar-dbg-${id}`,
      image: `ghaar-debug:${id}`,
      target,
      jobName,
      createdAt: this.now(),
      expiresAt: this.now() + mins * 60_000,
    };
    try {
      await this.d.docker.commit(runner, s.image);
      await this.d.docker.run(["-d", "--name", s.container, "--label", "ghaar.managed=1", "--label", "ghaar.kind=debug", "--volumes-from", runner, "--network", "host", "--entrypoint", "sleep", s.image, String(mins * 60)]);
    } catch (e) {
      this.d.log(`[ghaar] error: keeping ${runner} for debugging failed: ${(e as Error).message}`);
      await this.teardown(s);
      return null;
    }
    // Committing a large image can take minutes: the clock starts once the shell is available.
    s.createdAt = this.now();
    s.expiresAt = s.createdAt + mins * 60_000;
    this.sessions.set(id, s);
    this.d.log(`[ghaar] debug: kept failed job ${jobName} (${target}) as ${s.container} for ${mins} min`);
    return s;
  }

  /** Ends a session early (UI "release") or on expiry. */
  async release(id: string): Promise<boolean> {
    const s = this.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    await this.teardown(s);
    this.d.log(`[ghaar] debug: released ${s.container}`);
    return true;
  }

  /** Releases expired sessions; call periodically. */
  async sweep(): Promise<void> {
    for (const s of this.list()) if (s.expiresAt <= this.now()) await this.release(s.id);
  }

  /** Releases everything (shutdown / kill-all). */
  async releaseAll(): Promise<void> {
    for (const s of this.list()) await this.release(s.id);
  }

  /** A shell in the session's container; null for unknown sessions. */
  attach(id: string, onOutput: (chunk: string) => void): Pty | null {
    const s = this.get(id);
    if (!s) return null;
    return this.spawn([this.d.dockerBin, "exec", "-i", s.container, "sh", "-c", "exec bash -i 2>&1 || exec sh -i 2>&1"], onOutput);
  }

  private async teardown(s: DebugSession): Promise<void> {
    for (const step of [() => this.d.docker.rm([s.container, s.runner]), () => this.d.docker.rmi(s.image), () => this.d.cleanup(s.runner)]) {
      try {
        await step();
      } catch (e) {
        this.d.log(`[ghaar] error: debug cleanup of ${s.container}: ${(e as Error).message}`);
      }
    }
  }
}

/** A browser terminal WebSocket (server-side view). */
export interface TermSocket {
  data: { kind: "terminal"; session: string; actor: string; ip: string; pty?: Pty | null };
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}

export type AuditFn = (e: { actor: string; action: string; status: number; ip: string; detail: string }) => void;

/** Longest input line accepted from a terminal (larger frames are refused, not truncated). */
const MAX_FRAME = 4096;

/** Wires terminal sockets to shells in debug sessions, auditing open, every command line and close. */
export class Terminals {
  constructor(
    private debug: DebugSessions,
    private audit: AuditFn,
  ) {}

  private record(ws: TermSocket, action: string, detail: string, status = 200): void {
    this.audit({ actor: ws.data.actor, action, status, ip: ws.data.ip, detail });
  }

  open(ws: TermSocket): void {
    const pty = this.debug.attach(ws.data.session, (chunk) => ws.send(chunk));
    if (!pty) {
      this.record(ws, "debug terminal", `session ${ws.data.session} not found`, 404);
      ws.close(4404, "no such debug session");
      return;
    }
    ws.data.pty = pty;
    this.record(ws, "debug terminal opened", ws.data.session);
    void pty.done.then(() => ws.close(1000, "shell exited"));
  }

  message(ws: TermSocket, m: string): void {
    if (!ws.data.pty) return;
    if (m.length > MAX_FRAME) {
      this.record(ws, "debug command refused", `frame of ${m.length} bytes`, 413);
      ws.close(1009, "input too large");
      return;
    }
    this.record(ws, "debug command", `${ws.data.session}: ${m.trim().slice(0, 200)}`);
    ws.data.pty.write(m.endsWith("\n") ? m : `${m}\n`);
  }

  close(ws: TermSocket): void {
    if (!ws.data.pty) return;
    ws.data.pty.kill();
    ws.data.pty = null;
    this.record(ws, "debug terminal closed", ws.data.session);
  }
}
