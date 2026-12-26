/**
 * MCP server (#85): lets AI assistants inspect and operate GHAAR. JSON-RPC 2.0 (initialize, tools/list,
 * tools/call, ping). Every tool is a call to GHAAR's own HTTP API made with the caller's credentials, so roles,
 * validation and the audit log apply exactly as for the web UI.
 */
type Json = Record<string, any>;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Json;
  method: "GET" | "POST";
  path: (a: Json) => string;
  body?: (a: Json) => unknown;
}

const none = { type: "object", properties: {}, additionalProperties: false };
const id = (desc: string) => ({ type: "object", properties: { id: { type: "integer", description: desc } }, required: ["id"], additionalProperties: false });
const num = (v: unknown, name: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new McpError(-32602, `${name} must be a positive integer`);
  return n;
};
const repo = (v: unknown) => {
  if (typeof v !== "string" || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(v) || v.includes("..")) throw new McpError(-32602, "repo must look like owner/name");
  return v;
};

export const TOOLS: McpTool[] = [
  { name: "status", description: "Capacity, runners, queued jobs and why they wait, polling health, event-loop lag, storage warnings.", inputSchema: none, method: "GET", path: () => "/api/status" },
  { name: "list_targets", description: "Repositories and organizations GHAAR serves, with errors and workflow-scan results.", inputSchema: none, method: "GET", path: () => "/api/targets" },
  { name: "list_profiles", description: "Runner profiles (image, labels, limits, cache).", inputSchema: none, method: "GET", path: () => "/api/profiles" },
  { name: "job_history", description: "Recently finished jobs (status, duration, start-latency phases, resources).", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false }, method: "GET", path: (a) => `/api/jobs?limit=${a.limit === undefined ? 20 : num(a.limit, "limit")}` },
  { name: "job_detail", description: "One finished job including its log tail.", inputSchema: id("job id from job_history"), method: "GET", path: (a) => `/api/jobs/${num(a.id, "id")}` },
  { name: "workflow_runs", description: "Recent GitHub workflow runs of the served repositories.", inputSchema: none, method: "GET", path: () => "/api/runs?limit=30" },
  { name: "run_jobs", description: "Jobs and step timings of one workflow run.", inputSchema: { type: "object", properties: { repo: { type: "string" }, run_id: { type: "integer" } }, required: ["repo", "run_id"], additionalProperties: false }, method: "GET", path: (a) => `/api/runs/${repo(a.repo)}/${num(a.run_id, "run_id")}` },
  { name: "egress_domains", description: "Domains jobs looked up (egress audit) and the suggested allowlist.", inputSchema: none, method: "GET", path: () => "/api/egress" },
  { name: "recommendations", description: "Right-sizing recommendations per job from measured CPU/memory.", inputSchema: none, method: "GET", path: () => "/api/recommendations" },
  { name: "notifications", description: "Recent alert deliveries and active mutes.", inputSchema: none, method: "GET", path: () => "/api/alerts/log" },
  { name: "doctor", description: "Host checks: docker, disk, storage, clock, GitHub reachability.", inputSchema: none, method: "GET", path: () => "/api/doctor" },
  { name: "drain", description: "Stop taking new jobs; running jobs finish (operator).", inputSchema: none, method: "POST", path: () => "/api/actions/drain", body: () => ({}) },
  { name: "resume", description: "Take new jobs again; also lifts crash-loop pauses (operator).", inputSchema: none, method: "POST", path: () => "/api/actions/resume", body: () => ({}) },
  { name: "spawn_standby", description: "Start a warm standby runner for a profile (operator).", inputSchema: id("profile id"), method: "POST", path: () => "/api/actions/spawn", body: (a) => ({ profileId: num(a.id, "id") }) },
  { name: "prewarm_profile", description: "Rebuild a profile's cache image from its workflows' setup steps (admin).", inputSchema: id("profile id"), method: "POST", path: (a) => `/api/profiles/${num(a.id, "id")}/prewarm`, body: () => ({}) },
  { name: "sync_github_app", description: "Mirror GitHub App installations into targets (admin).", inputSchema: none, method: "POST", path: () => "/api/github-app/sync", body: () => ({}) },
  { name: "mute_alerts", description: "Mute one kind of alert (title before ':') for some minutes; errors still get through (operator).", inputSchema: { type: "object", properties: { kind: { type: "string" }, minutes: { type: "integer", minimum: 1 } }, required: ["kind"], additionalProperties: false }, method: "POST", path: () => "/api/alerts/mute", body: (a) => ({ kind: String(a.kind), minutes: a.minutes ?? 60 }) },
];

export class McpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export const PROTOCOL_VERSION = "2025-06-18";

/** One JSON-RPC message → its response (null for notifications). `call` performs the API request as the caller. */
export async function mcpHandle(msg: Json, call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>, version: string): Promise<Json | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "invalid request");
  if (msg.id === undefined) return null; // notification (e.g. notifications/initialized)
  try {
    switch (msg.method) {
      case "initialize":
        return reply({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "ghaar", version } });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === msg.params?.name);
        if (!tool) throw new McpError(-32602, `unknown tool "${msg.params?.name}"`);
        const args = (msg.params?.arguments ?? {}) as Json;
        const r = await call(tool.method, tool.path(args), tool.body?.(args));
        const text = JSON.stringify(r.body, null, 1);
        // API refusals (403 for the role, 400 bad input) are tool errors the model can read, not protocol errors
        return reply({ content: [{ type: "text", text: r.status >= 400 ? `HTTP ${r.status}: ${text}` : text }], isError: r.status >= 400 });
      }
      default:
        return fail(-32601, `method not found: ${msg.method}`);
    }
  } catch (e) {
    return e instanceof McpError ? fail(e.code, e.message) : fail(-32603, (e as Error).message);
  }
}
