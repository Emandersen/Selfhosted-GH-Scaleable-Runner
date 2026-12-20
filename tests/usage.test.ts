import { describe, expect, test } from "bun:test";
import { summarize, usageCsv } from "../src/usage.ts";

const rows = [
  { day: "2026-12-20", target: "o/a", profile: "universal", jobs: 2, seconds: 150 },
  { day: "2026-12-20", target: "o/b", profile: "gpu", jobs: 1, seconds: 600 },
  { day: "2026-12-19", target: "o/a", profile: "universal", jobs: 3, seconds: 61 },
];

describe("usage report (#43)", () => {
  test("aggregates minutes and computes hosted-equivalent cost", () => {
    const r = summarize(rows, 0.008, 30);
    expect(r.totals).toEqual([
      { target: "o/b", jobs: 1, minutes: 10, hostedCost: 0.08 },
      { target: "o/a", jobs: 5, minutes: 3.5, hostedCost: 0.03 }, // 211s → billed as 4 min
    ]);
    expect(r.total).toEqual({ jobs: 6, minutes: 13.5, hostedCost: 0.11 });
    expect(r).toMatchObject({ days: 30, pricePerMinute: 0.008, rows });
    expect(summarize([], 0.008, 7).totals).toEqual([]);
    // ties sort by name
    expect(summarize([{ ...rows[0]!, target: "z" }, rows[0]!], 1, 1).totals.map((t) => t.target)).toEqual(["o/a", "z"]);
  });

  test("csv quotes awkward names", () => {
    expect(usageCsv([...rows.slice(0, 1), { ...rows[1]!, target: 'we"ird,name' }], 0.01)).toBe(
      'day,target,profile,jobs,minutes,hosted_cost_usd\n2026-12-20,o/a,universal,2,2.5,0.03\n2026-12-20,"we""ird,name",gpu,1,10,0.1\n',
    );
  });
});
