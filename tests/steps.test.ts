import { describe, expect, test } from "bun:test";
import { slowdowns, stepDurations, type StepTiming } from "../src/steps.ts";
import { testStore } from "./helpers.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20);

describe("step timings (#40)", () => {
  test("parses step timings from runner log", () => {
    // the webhook's workflow_job.steps — what the runner reports to GitHub for each step
    expect(
      stepDurations([
        { name: "Set up job", conclusion: "success", started_at: "2026-12-20T10:00:00Z", completed_at: "2026-12-20T10:00:02.340Z" },
        { name: "Run npm ci", conclusion: "success", started_at: "2026-12-20T10:00:02Z", completed_at: "2026-12-20T10:01:30Z" },
        { name: "Deploy", conclusion: "skipped", started_at: "2026-12-20T10:01:30Z", completed_at: "2026-12-20T10:01:30Z" },
        { name: "Test", conclusion: "failure", started_at: "2026-12-20T10:01:30Z", completed_at: "2026-12-20T10:02:00Z" },
        { name: "Pending", conclusion: "success", started_at: "2026-12-20T10:01:30Z", completed_at: null },
        { name: "Garbled", conclusion: "success", started_at: "nope", completed_at: "2026-12-20T10:02:00Z" },
      ]),
    ).toEqual([
      { name: "Set up job", seconds: 2.3 },
      { name: "Run npm ci", seconds: 88 },
    ]);
    expect(stepDurations(undefined)).toEqual([]);
  });

  test("flags >X% slowdown vs baseline", () => {
    const rows: StepTiming[] = [];
    const add = (step: string, seconds: number[], daysAgo: number) => seconds.forEach((s, i) => rows.push({ repo: "o/r", workflow: "CI", job: "build", step, seconds: s, at: NOW - daysAgo * DAY - i }));
    add("npm ci", [60, 62, 58, 61], 14); // baseline ~60s
    add("npm ci", [85, 90, 88], 1); // last week ~88s: +47%
    add("checkout", [2, 2, 2], 14);
    add("checkout", [4, 4, 4], 1); // +100% but only 2s: noise
    add("tests", [100, 100, 100], 14);
    add("tests", [120, 120, 120], 1); // +20%: under threshold
    add("lint", [30, 30, 30], 14);
    add("lint", [60, 60], 1); // too few recent samples
    add("ancient", [1, 1, 1], 60); // outside the window entirely
    add("ancient", [100, 100, 100], 1);
    add("build", [50, 50, 50], 20);
    add("build", [100, 100, 100], 2); // +100%
    expect(slowdowns(rows, NOW)).toEqual([
      { repo: "o/r", workflow: "CI", job: "build", step: "build", recent: 100, baseline: 50, change: 1, samples: 3 },
      { repo: "o/r", workflow: "CI", job: "build", step: "npm ci", recent: 88, baseline: 60, change: 0.47, samples: 3 },
    ]);
    // a zero baseline never divides by zero
    expect(slowdowns([...[0, 0, 0].map((s) => ({ ...rows[0]!, step: "z", seconds: s })), ...[20, 20, 20].map((s) => ({ ...rows[0]!, step: "z", seconds: s, at: NOW - DAY }))], NOW)).toEqual([]);
  });

  test("stored per step and pruned after 35 days", () => {
    let now = NOW;
    const s = testStore(() => now);
    const key = { repo: "o/r", workflow: "CI", job: "build" };
    s.recordSteps(key, [{ name: "a", seconds: 1.5 }, { name: "b", seconds: 3 }]);
    expect(s.listStepTimings(0)).toEqual([
      { ...key, step: "a", seconds: 1.5, at: NOW },
      { ...key, step: "b", seconds: 3, at: NOW },
    ]);
    now += 36 * DAY;
    s.recordSteps(key, []);
    expect(s.listStepTimings(0)).toEqual([]);
  });
});
