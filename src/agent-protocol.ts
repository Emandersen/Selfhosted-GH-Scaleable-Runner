/**
 * Controller ⇄ agent protocol (#15): JSON messages over one WebSocket that the agent opens to the controller
 * (outbound only, NAT-friendly). The agent authenticates with `Authorization: Bearer <token>`: a one-time join
 * token the first time, then the node secret the controller hands back in `welcome`.
 */
import type { ContainerSpec, HostInventory } from "./host.ts";

export const PROTOCOL_VERSION = 1;
/** The agent says something at least this often; silence for 3× this means the node is gone. */
export const HEARTBEAT_MS = 10_000;

/** Operations the controller may ask an agent to run. */
export type AgentOp =
  | { op: "start"; spec: ContainerSpec }
  | { op: "writeJit"; name: string; jit: string }
  | { op: "watch"; name: string }
  | { op: "oomKilled"; name: string }
  | { op: "reapSiblings"; name: string }
  | { op: "commitCache"; name: string; ref: string; ttlDays: number }
  | { op: "rm"; names: string[] }
  | { op: "cleanup"; name: string }
  | { op: "pull"; image: string }
  | { op: "hygiene" };

export type ControllerMessage =
  /** After auth. `secret` is only sent when the agent joined with a one-time token: it must keep it. */
  | { type: "welcome"; node: string; protocol: number; secret?: string }
  | ({ type: "req"; id: number } & AgentOp);

export type AgentMessage =
  /** First message on every connection; `runners` are the containers the agent is still watching. */
  | { type: "hello"; protocol: number; version: string; inventory: HostInventory; runners: string[] }
  | { type: "heartbeat"; inventory: HostInventory }
  | { type: "res"; id: number; ok: true; result?: unknown }
  | { type: "res"; id: number; ok: false; error: string }
  | { type: "log"; name: string; line: string }
  | { type: "exit"; name: string; code: number };
