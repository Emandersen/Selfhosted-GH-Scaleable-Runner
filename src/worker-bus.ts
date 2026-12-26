/**
 * Worker bus (#76, #90): request/response between the main (UI/API) thread and a Bun Worker, so slow work
 * (disk, SQLite) can't stall the web UI. Requests carry ids; each has a timeout; a worker that dies is restarted
 * and pending requests fail; status() reports a degraded worker instead of hanging callers.
 */
export interface WorkerLike {
  postMessage(msg: unknown): void;
  terminate(): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: { message?: string }) => void) | null;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: unknown;
}

export interface WorkerBusDeps {
  name: string;
  create: () => WorkerLike;
  timeoutMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
  log?: (line: string) => void;
  /** Sent to every new worker before anything else (also after a restart), e.g. which database to open. */
  init?: { type: string; payload: unknown };
}

export class WorkerBus {
  private worker: WorkerLike;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private failures = 0;
  private lastError: string | null = null;

  constructor(private d: WorkerBusDeps) {
    this.worker = this.spawn();
  }

  private spawn(): WorkerLike {
    const w = this.d.create();
    w.onmessage = this.onMessage.bind(this);
    w.onerror = this.onError.bind(this);
    // id 0 is never pending, so its reply is ignored; messages are handled in order, so it comes first
    if (this.d.init) w.postMessage({ id: 0, ...this.d.init });
    return w;
  }

  private onMessage(e: { data: unknown }): void {
    const m = e.data as { id: number; ok: boolean; value?: unknown; error?: string };
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    (this.d.clearTimeout ?? clearTimeout)(p.timer as ReturnType<typeof setTimeout>);
    if (m.ok) {
      this.failures = 0;
      p.resolve(m.value);
    } else p.reject(new Error(m.error));
  }

  /** The worker crashed: fail what was in flight and start a fresh one. */
  private onError(e: { message?: string }): void {
    this.failures++;
    this.lastError = e.message ?? "worker crashed";
    this.d.log?.(`[ghaar] ${this.d.name} worker failed (${this.lastError}); restarting it`);
    for (const [id, p] of this.pending) {
      (this.d.clearTimeout ?? clearTimeout)(p.timer as ReturnType<typeof setTimeout>);
      p.reject(new Error(`${this.d.name} worker failed: ${this.lastError}`));
      this.pending.delete(id);
    }
    this.worker.terminate();
    this.worker = this.spawn();
  }

  request<T>(type: string, payload?: unknown): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = (this.d.setTimeout ?? setTimeout)(() => {
        this.pending.delete(id);
        this.failures++;
        reject(new Error(`${this.d.name} worker didn't answer "${type}" within ${this.d.timeoutMs ?? 30_000} ms`));
      }, this.d.timeoutMs ?? 30_000);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.worker.postMessage({ id, type, payload });
    });
  }

  /** Degraded after a crash or a timeout, until the next successful answer. */
  status(): { name: string; degraded: boolean; pending: number; lastError: string | null } {
    return { name: this.d.name, degraded: this.failures > 0, pending: this.pending.size, lastError: this.lastError };
  }

  close(): void {
    this.worker.terminate();
  }
}

/** Worker side: answers `{ id, type, payload }` messages with the matching handler's result. */
export function serveWorker(port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown): void }, handlers: Record<string, (payload: any) => unknown>): void {
  port.onmessage = async (e) => {
    const { id, type, payload } = e.data as { id: number; type: string; payload: unknown };
    const h = handlers[type];
    try {
      if (!h) throw new Error(`unknown request "${type}"`);
      port.postMessage({ id, ok: true, value: await h(payload) });
    } catch (err) {
      port.postMessage({ id, ok: false, error: (err as Error).message });
    }
  };
}
