import { describe, expect, test } from "bun:test";
import type { PastRun } from "../src/estimate.ts";
import { MIN_RUNS, recommend } from "../src/rightsize.ts";

const run = (cpu: number, mem: number, over: Partial<PastRun> = {}): PastRun => ({ status: "succeeded", exitCode: 0, log: "", resources: { peakCpu: cpu, peakMemMb: mem }, ...over });
const group = (runs: PastRun[], limits: { cpus?: string; memory?: string } = {}) => [{ target: "o/r", job: "build", profile: "universal", limits, runs }];

describe("right-sizing recommendations (#54)", () => {
  test("fewer than 5 runs gives no recommendation", () => {
    expect(MIN_RUNS).toBe(5);
    expect(recommend(group([run(1, 1000), run(1, 1000), run(1, 1000), run(1, 1000)], { cpus: "8" }))).toEqual([]);
    expect(recommend(group([...Array(6)].map(() => ({ status: "succeeded", exitCode: 0, log: "" })), { cpus: "8" }))).toEqual([]); // unmeasured runs don't count
  });

  test("p95 below half the limit recommends smaller", () => {
    const [r] = recommend(group([...Array(5)].map((_, i) => run(1 + i * 0.05, 1500 + i * 10)), { cpus: "8", memory: "8g" }));
    expect(r).toMatchObject({ kind: "oversized", runs: 5, p95Cpu: 1.2, p95MemMb: 1540 });
    expect(r!.message).toBe("CPU p95 1.2 of 8, memory p95 1.5 of 8.0 GB: profile universal could use about half (cpus 1.5, memory 2048m)");
    // only memory oversized; limits in other units
    expect(recommend(group([...Array(5)].map(() => run(3, 400)), { cpus: "4", memory: "2048m" }))[0]!.message).toStartWith("memory p95 0.4 of 2.0 GB");
    expect(recommend(group([...Array(5)].map(() => run(0.1, 100)), { memory: "4194304k" }))[0]!.kind).toBe("oversized");
    // well used: nothing to say
    expect(recommend(group([...Array(5)].map(() => run(3, 1500)), { cpus: "4", memory: "2g" }))).toEqual([]);
    expect(recommend(group([...Array(5)].map(() => run(3, 1500)), { memory: "junk" }))[0]!.kind).toBe("set-limits"); // unparsable limit = no limit
  });

  test("OOM kill flags undersized", () => {
    const runs = [run(1, 3000, { status: "failed", exitCode: 137 }), ...[...Array(5)].map(() => run(1, 2000))];
    const [r] = recommend(group(runs, { cpus: "8", memory: "8g" }));
    expect(r).toMatchObject({ kind: "undersized" });
    expect(r!.message).toBe("ran out of memory in 1 of the last 6 runs (p95 2.9 GB): give it more memory, e.g. a mem-5g label");
  });

  test("no limits: suggests sized labels", () => {
    const [r] = recommend(group([...Array(5)].map(() => run(1.6, 3000))));
    expect(r).toMatchObject({ kind: "set-limits" });
    expect(r!.message).toBe("no limits; p95 1.6 CPU / 2.9 GB: a cpu-2 / mem-4g label would cap it safely");
    expect(recommend(group([...Array(5)].map(() => run(0.1, 100))))[0]!.message).toContain("cpu-1 / mem-1g");
  });

  test("peaks include sibling containers", () => {
    // sampled peaks already include siblings (orchestrator.sampleUsage sums runner + ghaar.parent containers);
    // a group whose runner alone was small but with its database sibling is big is judged on the sum
    const [r] = recommend(group([...Array(5)].map(() => run(0.4 + 1.2, 300 + 2500)), { cpus: "2", memory: "3g" }));
    expect(r).toBeUndefined(); // 1.6/2 CPU and 2.7/3 GB: not oversized once the sibling is counted
  });
});
