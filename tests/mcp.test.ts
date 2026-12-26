import { describe, expect, test } from "bun:test";
import { McpError, mcpHandle, PROTOCOL_VERSION, TOOLS } from "../src/mcp.ts";

const call = (status = 200, body: unknown = { ok: true }) => {
  const seen: [string, string, unknown][] = [];
  return { seen, fn: async (m: string, p: string, b?: unknown) => (seen.push([m, p, b]), { status, body }) };
};
const rpc = (method: string, params?: unknown, id: number | null = 1) => ({ jsonrpc: "2.0", method, ...(id === null ? {} : { id }), ...(params === undefined ? {} : { params }) });

describe("MCP server (#85)", () => {
  test("initialize, ping, tools/list; notifications get no reply", async () => {
    const c = call();
    expect(await mcpHandle(rpc("initialize", {}), c.fn, "1.2.3")).toEqual({ jsonrpc: "2.0", id: 1, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "ghaar", version: "1.2.3" } } });
    expect(await mcpHandle(rpc("ping"), c.fn, "x")).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const list = (await mcpHandle(rpc("tools/list"), c.fn, "x"))!.result.tools;
    expect(list.map((t: { name: string }) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(list[0]).toEqual({ name: "status", description: expect.any(String), inputSchema: expect.objectContaining({ type: "object" }) });
    expect(await mcpHandle(rpc("notifications/initialized", undefined, null), c.fn, "x")).toBeNull();
    expect(c.seen).toEqual([]);
  });

  test("tools/call maps to the API; refusals are tool errors the model can read", async () => {
    const ok = call(200, { capacity: { active: 1 } });
    const r = await mcpHandle(rpc("tools/call", { name: "status" }), ok.fn, "x");
    expect(r!.result).toEqual({ content: [{ type: "text", text: JSON.stringify({ capacity: { active: 1 } }, null, 1) }], isError: false });
    expect(ok.seen).toEqual([["GET", "/api/status", undefined]]);
    const denied = call(403, { error: "drain needs the operator role" });
    const d = await mcpHandle(rpc("tools/call", { name: "drain" }), denied.fn, "x");
    expect(d!.result.isError).toBe(true);
    expect(d!.result.content[0].text).toStartWith("HTTP 403:");
    expect(denied.seen).toEqual([["POST", "/api/actions/drain", {}]]);
  });

  test("every tool builds its request; arguments are validated", async () => {
    const c = call();
    const args: Record<string, unknown> = { job_detail: { id: 4 }, run_jobs: { repo: "o/r", run_id: 9 }, spawn_standby: { id: 2 }, prewarm_profile: { id: 3 }, mute_alerts: { kind: "Job failed" }, job_history: { limit: 5 } };
    for (const t of TOOLS) await mcpHandle(rpc("tools/call", { name: t.name, arguments: args[t.name] ?? {} }), c.fn, "x");
    expect(c.seen.map(([m, p]) => `${m} ${p}`)).toContain("GET /api/jobs/4");
    expect(c.seen.map(([m, p]) => `${m} ${p}`)).toContain("GET /api/runs/o/r/9");
    expect(c.seen.map(([m, p]) => `${m} ${p}`)).toContain("GET /api/jobs?limit=5");
    expect(c.seen.find(([, p]) => p === "/api/actions/spawn")![2]).toEqual({ profileId: 2 });
    expect(c.seen.find(([, p]) => p === "/api/alerts/mute")![2]).toEqual({ kind: "Job failed", minutes: 60 });
    await mcpHandle(rpc("tools/call", { name: "job_history" }), c.fn, "x");
    expect(c.seen.at(-1)![1]).toBe("/api/jobs?limit=20");
    expect((await mcpHandle(rpc("tools/call", { name: "job_detail", arguments: { id: "x" } }), c.fn, "x"))!.error).toEqual({ code: -32602, message: "id must be a positive integer" });
    expect((await mcpHandle(rpc("tools/call", { name: "run_jobs", arguments: { repo: "../etc", run_id: 1 } }), c.fn, "x"))!.error.message).toBe("repo must look like owner/name");
    expect((await mcpHandle(rpc("tools/call", { name: "nope" }), c.fn, "x"))!.error).toEqual({ code: -32602, message: 'unknown tool "nope"' });
  });

  test("protocol errors: invalid request, unknown method, internal failure", async () => {
    const c = call();
    expect((await mcpHandle({ id: 1, method: "x" }, c.fn, "x"))!.error.code).toBe(-32600);
    expect((await mcpHandle(null as never, c.fn, "x"))!.error).toEqual({ code: -32600, message: "invalid request" });
    expect((await mcpHandle(rpc("resources/list"), c.fn, "x"))!.error).toEqual({ code: -32601, message: "method not found: resources/list" });
    const boom = async () => {
      throw new Error("socket closed");
    };
    expect((await mcpHandle(rpc("tools/call", { name: "status" }), boom, "x"))!.error).toEqual({ code: -32603, message: "socket closed" });
    expect(new McpError(-1, "m").code).toBe(-1);
  });
});
