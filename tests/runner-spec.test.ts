import { describe, expect, test } from "bun:test";
import { limitFlags, sizedLimits, splitSized } from "../src/runner-spec.ts";

const caps = { cpus: 16, memoryGb: 64 };

describe("label-based sizing (#53)", () => {
  test("sized labels ignored when SIZED_LABELS is off", () => {
    const labels = ["self-hosted-autoscale", "cpu-4", "mem-8g"];
    expect(splitSized(labels, false)).toEqual({ rest: labels, sized: [] });
  });

  test("cpu-/mem- labels override profile limits", () => {
    const { rest, sized } = splitSized(["self-hosted-autoscale", "CPU-4", "mem-8G", "gpu", "cpu-x", "mem-8", "disk-20g"], true);
    expect(rest).toEqual(["self-hosted-autoscale", "gpu", "cpu-x", "mem-8", "disk-20g"]); // only exact cpu-<n> / mem-<n>g are sizes
    expect(sized).toEqual(["cpu-4", "mem-8g"]);
    const r = sizedLimits(sized, { cpus: "2", memory: "4g", pidsLimit: 512 }, caps) as { limits: Record<string, unknown> };
    expect(r.limits).toEqual({ cpus: "4", memory: "8g", pidsLimit: 512 });
    expect(limitFlags(r.limits)).toEqual(["--cpus", "4", "--memory", "8g", "--memory-swap", "8g", "--pids-limit", "512"]);
    // only one of the two: the other keeps the profile's value
    expect((sizedLimits(["mem-2g"], { cpus: "2" }, caps) as any).limits).toEqual({ cpus: "2", memory: "2g" });
    expect((sizedLimits([], { cpus: "2" }, caps) as any).limits).toEqual({ cpus: "2" });
  });

  test("request above profile cap is refused", () => {
    expect(sizedLimits(["cpu-32"], {}, caps)).toEqual({ error: "cpu-32 is above this profile's cap of 16 CPUs" });
    expect(sizedLimits(["mem-128g"], {}, caps)).toEqual({ error: "mem-128g is above this profile's cap of 64 GB" });
    expect(sizedLimits(["cpu-0"], {}, caps)).toEqual({ error: "cpu-0 is above this profile's cap of 16 CPUs" });
    expect(sizedLimits(["mem-0g"], {}, caps)).toMatchObject({ error: expect.stringContaining("mem-0g") });
    expect(sizedLimits(["cpu-2", "cpu-4"], {}, caps)).toEqual({ error: "conflicting cpu labels (cpu-2, cpu-4)" });
    expect(sizedLimits(["mem-2g", "mem-4g"], {}, caps)).toEqual({ error: "conflicting mem labels (mem-2g, mem-4g)" });
  });
});
