import { describe, expect, test } from "bun:test";
import { testStore } from "./helpers.ts";

describe("flaky jobs (#41)", () => {
  const o = (sha: string, attempt: number, conclusion: string, job = "test") => ({ repo: "o/r", workflow: "CI", job, sha, attempt, conclusion });

  test("fail then pass on same sha marks flaky", () => {
    let now = 1_000;
    const s = testStore(() => now);
    expect(s.recordOutcome(o("aaa", 1, "failure"))).toBe(false);
    expect(s.listFlaky()).toEqual([]);
    now = 2_000;
    expect(s.recordOutcome(o("aaa", 2, "success"))).toBe(true);
    expect(s.listFlaky()).toEqual([{ repo: "o/r", workflow: "CI", job: "test", commits: 1, lastAt: 2_000, lastSha: "aaa" }]);
  });

  test("different commits, cancelled runs and redelivered webhooks are not flakes; counts per commit", () => {
    let now = 1_000;
    const s = testStore(() => now);
    expect(s.recordOutcome(o("aaa", 1, "failure"))).toBe(false);
    expect(s.recordOutcome(o("bbb", 1, "success"))).toBe(false); // fixed by a new commit: not flaky
    expect(s.recordOutcome(o("aaa", 2, "cancelled"))).toBe(false);
    expect(s.recordOutcome(o("aaa", 1, "failure"))).toBe(false); // same delivery twice
    expect(s.listFlaky()).toEqual([]);
    // two commits flaked on "test", one on "lint"; the latest flake's sha is reported
    s.recordOutcome(o("ccc", 1, "success"));
    now = 5_000;
    s.recordOutcome(o("ccc", 2, "failure"));
    now = 3_000;
    s.recordOutcome(o("aaa", 3, "success"));
    s.recordOutcome(o("ddd", 1, "failure", "lint"));
    s.recordOutcome(o("ddd", 2, "success", "lint"));
    expect(s.listFlaky()).toEqual([
      { repo: "o/r", workflow: "CI", job: "test", commits: 2, lastAt: 5_000, lastSha: "ccc" },
      { repo: "o/r", workflow: "CI", job: "lint", commits: 1, lastAt: 3_000, lastSha: "ddd" },
    ]);
    // outcomes older than 90 days are pruned
    now += 91 * 86_400_000;
    s.recordOutcome(o("eee", 1, "success"));
    expect(s.listFlaky()).toEqual([]);
  });
});
