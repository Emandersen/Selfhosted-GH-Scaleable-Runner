import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { EgressLog } from "../src/egress.ts";
import { serveEgressWriter } from "../src/egress-writer.ts";
import { egressWorker } from "../src/main.ts";
import { serveWorker, WorkerBus, type WorkerLike } from "../src/worker-bus.ts";
import { tempDir } from "./helpers.ts";

/** A fake worker whose "thread" is a handler map served by serveWorker in-process. */
function fakeWorker(handlers: Record<string, (p: any) => unknown>, made: WorkerLike[]) {
  return () => {
    const port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: (m: unknown) => queueMicrotask(() => w.onmessage?.({ data: m })) };
    const w: WorkerLike & { terminated?: boolean } = {
      onmessage: null,
      onerror: null,
      postMessage: (m) => queueMicrotask(() => port.onmessage?.({ data: m })),
      terminate: () => void (w.terminated = true),
    };
    serveWorker(port, handlers);
    made.push(w);
    return w;
  };
}

describe("worker bus (#76, #90)", () => {
  test("request/response, handler errors, unknown requests", async () => {
    const made: WorkerLike[] = [];
    const bus = new WorkerBus({ name: "t", create: fakeWorker({ add: (p: [number, number]) => p[0] + p[1], boom: () => { throw new Error("nope"); }, slow: async () => 7 }, made) });
    expect(await bus.request("add", [2, 3])).toBe(5);
    expect(await bus.request("slow")).toBe(7);
    await expect(bus.request("boom")).rejects.toThrow("nope");
    await expect(bus.request("missing")).rejects.toThrow('unknown request "missing"');
    expect(bus.status()).toEqual({ name: "t", degraded: false, pending: 0, lastError: null });
    made[0]!.onmessage!({ data: { id: 999, ok: true } }); // a late/unknown reply is ignored
    bus.close();
    expect((made[0] as { terminated?: boolean }).terminated).toBe(true);
  });

  test("timeouts mark the worker degraded until the next answer; a crash fails pending requests and restarts it", async () => {
    const made: WorkerLike[] = [];
    let fire: (() => void) | null = null;
    const logs: string[] = [];
    const bus = new WorkerBus({ name: "w", create: fakeWorker({ hang: () => new Promise(() => {}), ok: () => 1 }, made), timeoutMs: 5, setTimeout: (fn) => ((fire = fn), 1), clearTimeout: () => {}, log: (l) => logs.push(l) });
    const hung = bus.request("hang");
    fire!();
    await expect(hung).rejects.toThrow('w worker didn\'t answer "hang" within 5 ms');
    expect(bus.status().degraded).toBe(true);
    expect(await bus.request("ok")).toBe(1);
    expect(bus.status().degraded).toBe(false);
    const inflight = bus.request("hang");
    made[0]!.onerror!({ message: "segfault" });
    await expect(inflight).rejects.toThrow("w worker failed: segfault");
    expect(made).toHaveLength(2); // restarted
    expect((made[0] as { terminated?: boolean }).terminated).toBe(true);
    expect(bus.status()).toMatchObject({ degraded: true, lastError: "segfault" });
    expect(logs).toEqual(["[ghaar] w worker failed (segfault); restarting it"]);
    made[1]!.onerror!({}); // no message
    expect(bus.status().lastError).toBe("worker crashed");
    expect(await bus.request("ok")).toBe(1); // the fresh worker answers
  });

  test("real worker thread: egress writes happen off the main thread; the main thread reads them (WAL)", async () => {
    const dir = join(tempDir(), "db");
    const bus = new WorkerBus({ name: "egress-writer", create: egressWorker, init: { type: "open", payload: dir }, timeoutMs: 10_000 });
    expect(await bus.request("recordMany", [{ repo: "o/r", job: "j", domain: "a.example" }, { repo: "o/r", job: "j", domain: "a.example" }])).toEqual([true, false]);
    expect(new EgressLog(dir).domains("o/r").map((d) => [d.domain, d.count])).toEqual([["a.example", 2]]);
    bus.close();
    // the same logic, served in-process (what the worker entry runs)
    const port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: (m: unknown) => void replies.push(m) };
    const replies: unknown[] = [];
    serveEgressWriter(port);
    await port.onmessage!({ data: { id: 1, type: "recordMany", payload: [] } }); // not opened yet
    await port.onmessage!({ data: { id: 0, type: "open", payload: join(tempDir(), "db2") } });
    await port.onmessage!({ data: { id: 2, type: "recordMany", payload: [{ repo: "o/r", job: "j", domain: "b.example" }] } });
    expect(replies).toEqual([{ id: 1, ok: false, error: "egress writer not opened" }, { id: 0, ok: true, value: undefined }, { id: 2, ok: true, value: [true] }]);
  });
});
