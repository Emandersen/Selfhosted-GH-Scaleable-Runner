import { describe, expect, test } from "bun:test";
import { estimate, parseStats, resourceFailure, type PastRun } from "../src/estimate.ts";

const ok = (cpu: number, mem: number): PastRun => ({ status: "succeeded", exitCode: 0, log: "", resources: { peakCpu: cpu, peakMemMb: mem } });

describe("resource estimation (#92)", () => {
  test("no measured history → no estimate", () => {
    expect(estimate([])).toBeNull();
    expect(estimate([{ status: "succeeded", exitCode: 0, log: "", resources: null }, { status: "succeeded", exitCode: 0, log: "" }])).toBeNull();
  });

  test("p95 of measured peaks plus 25% headroom, with floors and rounding", () => {
    const e = estimate([ok(1.2, 2000), ok(1.6, 2800), ok(0.8, 1500)])!;
    expect(e).toEqual({ cpu: 2, memMb: 3520, reason: "p95 of 3 run(s) + 25%" });
    expect(estimate([ok(0.1, 50)])).toEqual({ cpu: 0.5, memMb: 256, reason: "p95 of 1 run(s) + 25%" });
  });

  test("resource failures raise the failing dimension ×1.5; successes since then let it decay out of the window", () => {
    const oom: PastRun = { status: "failed", exitCode: 1, log: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", resources: { peakCpu: 1, peakMemMb: 2000 } };
    const e = estimate([oom, ok(1, 2000)])!;
    expect(e.memMb).toBe(3776); // 2000 × 1.25 × 1.5 → rounded up to 64
    expect(e.reason).toContain("memory ×1.5: ran out of memory last run");
    const timeout: PastRun = { status: "timeout", exitCode: 1, log: "", resources: { peakCpu: 2, peakMemMb: 1000 } };
    const t = estimate([ok(2, 1000), timeout])!;
    expect(t.cpu).toBe(3.8);
    expect(t.reason).toContain("CPU ×1.5: timed out recently");
    expect(estimate([ok(1, 2000), ok(1, 2000), ok(1, 2000), oom])!.reason).not.toContain("memory ×"); // aged out
    expect(estimate([{ ...oom, exitCode: 137, log: "" }, timeout])!.reason).toContain("timed out recently");
    expect(estimate([timeout])!.reason).toContain("timed out last run");
  });

  test("what counts as a resource failure", () => {
    expect(resourceFailure({ status: "infra", exitCode: 137, log: "" })).toBe("memory");
    expect(resourceFailure({ status: "failed", exitCode: 1, log: "npm ERR! ENOSPC: no space left on device" })).toBe("memory");
    expect(resourceFailure({ status: "succeeded", exitCode: 0, log: "Killed a stale process" })).toBeNull(); // success: ignore the words
    expect(resourceFailure({ status: "timeout", exitCode: 1, log: "" })).toBe("cpu");
    expect(resourceFailure({ status: "failed", exitCode: 1, log: "assertion failed" })).toBeNull();
  });

  test("parses docker stats output into cores and MB", () => {
    const m = parseStats("ghaar-a\t150.5%\t1.5GiB / 15.4GiB\nghaar-b\t3%\t512MiB / 2GiB\nghaar-c\t0%\t800KiB / 1GiB\nbad line\nghaar-d\t1%\t2B / 1GiB\nghaar-e\t1%\t1weird / x\n");
    expect(m.get("ghaar-a")).toEqual({ cpu: 1.505, memMb: 1536 });
    expect(m.get("ghaar-b")).toEqual({ cpu: 0.03, memMb: 512 });
    expect(m.get("ghaar-c")!.memMb).toBeCloseTo(0.78, 2);
    expect(m.get("ghaar-d")!.memMb).toBeCloseTo(0, 5);
    expect(m.get("ghaar-e")!.memMb).toBe(1);
    expect(m.has("bad line")).toBe(false);
  });
});
