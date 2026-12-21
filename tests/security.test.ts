import { describe, expect, test } from "bun:test";
import { Agent, checkFlags, SecurityError } from "../src/agent.ts";
import type { RunnerHost } from "../src/host.ts";

describe("agent-side safety (#15)", () => {
  test("agent refuses docker flags outside its local allowlist", async () => {
    expect(() => checkFlags("", new Set())).not.toThrow();
    expect(() => checkFlags("--privileged", new Set())).toThrow(SecurityError);
    expect(() => checkFlags("--device /dev/kfd --device=/dev/dri", new Set(["--device"]))).not.toThrow();
    expect(() => checkFlags("--device /dev/kfd -v /:/host", new Set(["--device"]))).toThrow("docker flag -v is not allowed on this node");
    expect(() => checkFlags("--network=host", new Set(["--device"]))).toThrow("--network");

    // the agent applies it (and a name check) before touching docker
    const started: string[] = [];
    const host = { start: async (s: { name: string }) => (started.push(s.name), { fromCache: false }), inventory: () => ({}) } as unknown as RunnerHost & { inventory(): never };
    const a = new Agent({ host, connect: () => ({ send() {}, close() {} }), url: "http://x", token: "t", saveSecret() {}, version: "1", allowedFlags: new Set(["--device"]), log() {} });
    const spec = { name: "ghaar-1", kind: "active", profileId: 1, image: "i", useCache: false, cacheRef: "r", cacheTtlDays: 0, entrypoint: "", extraFlags: "" } as const;
    expect(a.run({ op: "start", spec: { ...spec, extraFlags: "--privileged" } })).rejects.toThrow("--privileged is not allowed");
    expect(a.run({ op: "start", spec: { ...spec, name: "mysql" } })).rejects.toThrow("refusing container name mysql");
    expect(a.run({ op: "start", spec: { ...spec, name: "ghaar-1; rm -rf /" } })).rejects.toThrow("refusing container name");
    await a.run({ op: "start", spec: { ...spec, extraFlags: "--device /dev/dri" } });
    expect(started).toEqual(["ghaar-1"]);
  });
});

describe("agent transport (#72)", () => {
  test("agent refuses ws:// to a public controller without --insecure", async () => {
    const { checkJoinUrl, privateHost } = await import("../src/agent.ts");
    for (const ok of ["http://192.168.1.10:8080", "ws://10.0.0.5", "http://127.0.0.1:18080", "http://ghaar.local", "http://[::1]:8080", "http://172.20.0.2", "http://100.100.1.1", "https://ghaar.example.com"]) expect(() => checkJoinUrl(ok, false)).not.toThrow();
    for (const bad of ["http://ghaar.example.com", "ws://203.0.113.5:8080", "http://172.32.0.1", "http://[2001:db8::1]"]) expect(() => checkJoinUrl(bad, false)).toThrow("use https (wss) or pass --insecure");
    expect(() => checkJoinUrl("http://ghaar.example.com", true)).not.toThrow();
    expect(privateHost("fe80::1")).toBe(true);
    expect(privateHost("169.254.1.1")).toBe(true);
    expect(privateHost("x.internal")).toBe(true);
    expect(privateHost("8.8.8.8")).toBe(false);
  });

  test("agent rejects a controller whose TLS fingerprint does not match the pinned one", async () => {
    const { normalizeFingerprint, pinnedConnect, tlsFingerprint } = await import("../src/agent.ts");
    const dir = `${import.meta.dir}/fixtures/tls`;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", tls: { cert: Bun.file(`${dir}/cert.pem`), key: Bun.file(`${dir}/key.pem`) }, fetch: () => new Response("ok") });
    try {
      const real = "sha256:A8:4C:AD:8C:DA:80:00:0A:B4:EF:39:96:BD:50:D6:59:77:F7:5A:A8:9E:44:6E:8B:B9:22:BF:32:BD:E1:38:18";
      expect(await tlsFingerprint(`https://127.0.0.1:${server.port}`)).toBe(normalizeFingerprint(real));
      await expect(tlsFingerprint("https://127.0.0.1:1")).rejects.toThrow();
      const opened: string[] = [];
      const inner = (url: string) => (opened.push(url), { send: () => {}, close: () => void opened.push("closed") });
      const run = (pin: string) =>
        new Promise<[number, string] | "open">((resolve) => {
          const c = pinnedConnect(pin, inner as never)(`wss://127.0.0.1:${server.port}/api/agent/ws`, "secret", { open: () => {}, message: () => {}, close: (code: number, reason: string) => resolve([code, reason]) });
          setTimeout(() => (opened.length ? resolve("open") : undefined), 300);
          return c;
        });
      // wrong pin: refused before anything is sent; the token never leaves
      const r = await run("sha256:00:11");
      expect(r).toEqual([4001, expect.stringContaining("does not match the pinned one")]);
      expect(opened).toEqual([]);
      // right pin: connects
      expect(await run(real)).toBe("open");
      expect(opened).toEqual([`wss://127.0.0.1:${server.port}/api/agent/ws`]);
      // unreachable: TLS check fails cleanly; closing early is harmless
      const failed = await new Promise<[number, string]>((resolve) => pinnedConnect(real, inner as never)("wss://127.0.0.1:1/x", "t", { open: () => {}, message: () => {}, close: (c: number, why: string) => resolve([c, why]) }));
      expect(failed[0]).toBe(4002);
      const c = pinnedConnect(real, inner as never)(`wss://127.0.0.1:${server.port}/x`, "t", { open: () => {}, message: () => {}, close: () => {} });
      c.close();
      c.send("x");
      await Bun.sleep(200);
      expect(opened).toHaveLength(1); // closed before the check finished: never connected
    } finally {
      server.stop(true);
    }
  });
});
