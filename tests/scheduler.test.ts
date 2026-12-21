import { describe, expect, test } from "bun:test";
import { explain, schedule, type NodeView, type PlacementRequest } from "../src/scheduler.ts";

const node = (id: string, labels: string[], used = 0, max = 2, online = true): NodeView => ({ id, labels, used, max, online });
const any: PlacementRequest = { fits: () => true };
const pick = (nodes: NodeView[], req: PlacementRequest, cursor = 0) => {
  const p = schedule(nodes, req, cursor);
  return p.node ? p.node.id : `none: ${(p as { reason: string }).reason}`;
};

describe("scheduler (#16)", () => {
  test("filters by required labels", () => {
    const nodes = [node("local", ["x64"]), node("gpu-box", ["x64", "GPU"]), node("pi", ["arm64"])];
    // profile requires a gpu node: only the gpu node, label match is case-insensitive
    expect(pick(nodes, { ...any, requiredNodeLabels: ["gpu"] })).toBe("gpu-box");
    // job labels (via fits) also filter: an arm64 job only fits the pi
    expect(pick(nodes, { fits: (l) => l.includes("arm64") })).toBe("pi");
    // offline and full nodes are skipped
    expect(pick([node("gpu-box", ["gpu"], 0, 2, false), node("g2", ["gpu"], 2, 2)], { ...any, requiredNodeLabels: ["gpu"] })).toStartWith("none:");
  });

  test("scores by free capacity", () => {
    // larger share of free slots wins
    expect(pick([node("a", [], 3, 4), node("b", [], 1, 4)], any)).toBe("b");
    expect(pick([node("big", [], 4, 8), node("small", [], 0, 2)], any)).toBe("small");
    // equal nodes: the cursor rotates, so consecutive placements spread evenly
    const eq = [node("a", []), node("b", []), node("c", [])];
    expect([0, 1, 2, 3].map((c) => pick(eq, any, c))).toEqual(["a", "b", "c", "a"]);
  });

  test("honours affinity and anti-affinity", () => {
    const nodes = [node("local", [], 0, 4), node("fast", [], 1, 2)];
    // preferred node wins while it has room even with less free capacity
    expect(pick(nodes, { ...any, prefer: ["FAST"] })).toBe("fast");
    // ...and falls back when it is full
    expect(pick([node("local", [], 0, 4), node("fast", [], 2, 2)], { ...any, prefer: ["fast"] })).toBe("local");
    // avoided nodes are never used, even if they are the only ones with room
    expect(pick([node("local", [], 4, 4), node("shared", [])], { ...any, avoid: ["shared"] })).toStartWith("none:");
  });

  test("idle node with no standby is still eligible and gets a cold runner (#17)", () => {
    // a node with zero runners (no standby, nothing running) is a normal placement target
    expect(pick([node("local", [], 4, 4), node("idle", ["x64"], 0, 2)], any)).toBe("idle");
    expect(pick([node("idle", ["gpu"], 0, 1)], { ...any, requiredNodeLabels: ["gpu"] })).toBe("idle");
  });

  test("explains unschedulable jobs", () => {
    expect(explain([node("local", ["x64"])], { ...any, requiredNodeLabels: ["gpu"] })).toBe("no node has gpu");
    expect(explain([node("local", ["x64"])], { fits: () => false })).toBe("no node offers the job's labels");
    expect(explain([node("shared", [])], { ...any, avoid: ["shared"] })).toBe("no node offers the job's labels (avoiding shared)");
    expect(explain([node("g", ["gpu"], 0, 2, false)], { ...any, requiredNodeLabels: ["gpu"] })).toBe("every matching node is offline (g)");
    expect(explain([node("g", ["gpu"], 2, 2)], any)).toBe("all 1 matching node is full");
    expect(explain([node("a", [], 1, 1), node("b", [], 1, 1)], any)).toBe("all 2 matching nodes are full");
    expect(schedule([node("a", [], 1, 1)], any)).toEqual({ node: null, reason: "all 1 matching node is full" });
  });
});
