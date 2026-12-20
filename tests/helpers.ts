import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import { deriveKey } from "../src/crypto.ts";
import { Store } from "../src/db.ts";
import type { Exec, ExecResult, StreamHandle } from "../src/exec.ts";
import type { FetchFn } from "../src/github.ts";

export type Handler = (cmd: string[]) => Partial<ExecResult> | undefined | Promise<Partial<ExecResult> | undefined>;

/** Fake process runner that simulates the docker CLI lifecycle. */
export class FakeExec implements Exec {
  calls: string[][] = [];
  handlers: Handler[] = [];
  waits = new Map<string, (code: number) => void>();
  removed = new Set<string>();
  streams = new Map<string, (line: string) => void>();
  killed: string[] = [];

  on(h: Handler): this {
    this.handlers.push(h);
    return this;
  }

  async run(cmd: string[]): Promise<ExecResult> {
    this.calls.push(cmd);
    for (const h of this.handlers) {
      const r = await h(cmd);
      if (r) return { code: 0, stdout: "", stderr: "", ...r };
    }
    if (cmd[1] === "wait" && this.removed.has(cmd[2]!)) return { code: 1, stdout: "", stderr: "No such container" };
    if (cmd[1] === "wait") {
      const code = await new Promise<number>((res) => this.waits.set(cmd[2]!, res));
      return { code: 0, stdout: `${code}\n`, stderr: "" };
    }
    if (cmd[1] === "rm" && cmd[2] === "-f") for (const n of cmd.slice(3)) {
        this.removed.add(n);
        this.exit(n, 137);
      }
    return { code: 0, stdout: "", stderr: "" };
  }

  stream(cmd: string[], onLine: (line: string) => void): StreamHandle {
    this.calls.push(cmd);
    const name = cmd.at(-1)!;
    this.streams.set(name, onLine);
    return { done: Promise.resolve(0), kill: () => this.killed.push(name) };
  }

  exit(name: string, code: number): void {
    const w = this.waits.get(name);
    this.waits.delete(name);
    w?.(code);
  }

  log(name: string, line: string): void {
    this.streams.get(name)!(line);
  }

  find(pred: (c: string[]) => boolean): string[][] {
    return this.calls.filter(pred);
  }
}

export function tempDir(prefix = "ghaar-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  const data = tempDir();
  const tmp = tempDir();
  return loadConfig({ DATA_DIR: data, HOST_DATA_DIR: `/host${data}`, HOST_TMP_DIR: tmp, ...overrides });
}

export function testStore(now: () => number = Date.now, path = ":memory:"): Store {
  return new Store(path, deriveKey("test"), {
    globalMaxRunners: 4,
    pollInterval: 3,
    cacheTtlDays: 7,
    discordWebhook: "",
    ntfyUrl: "",
    webhookSecret: "",
    minStandbyRunners: 1,
    maxJobMinutes: 60,
  }, now);
}

/** Creates a fake extracted actions-runner dist so ensureRunnerDist is a no-op. */
export function seedRunnerDist(cfg: Config): void {
  const dir = join(cfg.dataDir, ".cache", "actions-runner");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
}

type Route = { method: string; match: RegExp; respond: (url: string, init: RequestInit) => Response | Promise<Response> };

export class FakeFetch {
  calls: { url: string; init: RequestInit }[] = [];
  routes: Route[] = [];

  on(method: string, match: RegExp, respond: Route["respond"]): this {
    this.routes.unshift({ method, match, respond });
    return this;
  }

  fn: FetchFn = async (url, init = {}) => {
    this.calls.push({ url, init });
    const method = init.method ?? "GET";
    const r = this.routes.find((x) => x.method === method && x.match.test(url));
    if (!r) return new Response("no route", { status: 599 });
    return r.respond(url, init);
  };
}

export function jsonRes(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

export const flush = () => new Promise((r) => setTimeout(r, 0));

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** The stored PAT for a credential (null for missing or GitHub App credentials). */
export function pat(store: Store, id: number | null): string | null {
  const s = store.getCredentialSource(id);
  return s && "token" in s ? s.token : null;
}

/** Token source that only resolves PATs (no GitHub App). */
export const patTokens = (store: Store) => ({ get: async (id: number | null) => pat(store, id) });
