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
