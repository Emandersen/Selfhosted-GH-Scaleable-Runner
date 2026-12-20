import { describe, expect, test } from "bun:test";
import { badgeState, badgeSvg, Metrics, percentile } from "../src/metrics.ts";

describe("metrics (#22)", () => {
  test("percentile: nearest rank, empty → null", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5, 1, 3], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 100], 0.95)).toBe(100);
    expect(percentile([7], 0)).toBe(7);
  });

  test("queue wait from GitHub's created_at; standby vs cold; 24h window", () => {
    const clock = { now: 1_000_000_000 };
    const m = new Metrics(() => clock.now);
    m.dispatched(clock.now - 2000, true);
    m.dispatched(clock.now - 40_000, false);
    m.dispatched(undefined, false); // unknown creation time: counted, not observed
    m.dispatched(clock.now + 5000, true); // clock skew: clamped to 0
    expect(m.recentWaits()).toEqual({ p50: 2, p95: 40, n: 3 });
    expect([m.standbyHits, m.coldStarts]).toEqual([2, 2]);
    clock.now += 25 * 3600 * 1000;
    expect(m.recentWaits()).toEqual({ p50: null, p95: null, n: 0 });
    expect(m.queueWait.count).toBe(3); // the histogram is cumulative
  });

  test("Prometheus text exposition", () => {
    const m = new Metrics(() => 100_000);
    m.dispatched(97_000, true);
    m.jobDuration.observe(90);
    m.webhookDeliveries = 4;
    const text = m.render({ runners: { active: 1, standby: 2 }, capacityMax: 4, jobsByStatus: { succeeded: 3, infra: 1 }, github: { requests: 10, notModified: 7, rateRemaining: 4990 } });
    for (const line of [
      'ghaar_runners{kind="active"} 1',
      'ghaar_runners{kind="standby"} 2',
      "ghaar_capacity_max 4",
      'ghaar_jobs_total{status="infra"} 1',
      'ghaar_queue_wait_seconds_bucket{le="2"} 0',
      'ghaar_queue_wait_seconds_bucket{le="5"} 1',
      'ghaar_queue_wait_seconds_bucket{le="+Inf"} 1',
      "ghaar_queue_wait_seconds_sum 3",
      'ghaar_job_duration_seconds_bucket{le="120"} 1',
      'ghaar_dispatch_total{path="standby"} 1',
      "ghaar_webhook_deliveries_total 4",
      "ghaar_github_not_modified_total 7",
      "ghaar_github_rate_remaining 4990",
    ])
      expect(text).toContain(`${line}\n`);
    expect(m.render({ runners: { active: 0, standby: 0 }, capacityMax: 1, jobsByStatus: {}, github: { requests: 0, notModified: 0, rateRemaining: null } })).not.toContain("rate_remaining");
  });
});

describe("badge (#47)", () => {
  test("escapes text, sizes to content, colours by state", () => {
    const svg = badgeSvg("a<b", "x&y", "#123");
    expect(svg).toContain("a&lt;b");
    expect(svg).toContain("x&amp;y");
    expect(svg).toContain('fill="#123"');
    expect(svg).toContain('width="62"');
    expect(badgeState({ draining: false, active: 1, max: 4 })).toEqual({ value: "1/4 busy", color: "#4c1" });
    expect(badgeState({ draining: false, active: 4, max: 4 }).color).toBe("#fe7d37");
    expect(badgeState({ draining: true, active: 0, max: 4 }).value).toBe("draining");
  });
});
