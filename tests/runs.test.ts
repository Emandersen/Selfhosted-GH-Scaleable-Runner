import { describe, expect, test } from "bun:test";
import { parseLog, toJobView, toRunRow } from "../src/runs.ts";

describe("Actions run viewer (#82)", () => {
  test("runs map from GitHub's workflow_runs", () => {
    const r = toRunRow("o/r", { id: 1, name: "CI", display_title: "fix: x", head_branch: "main", event: "push", status: "completed", conclusion: "success", actor: { login: "me" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:05:00Z", html_url: "https://gh/run/1" });
    expect(r).toEqual({ id: 1, repo: "o/r", workflow: "CI", title: "fix: x", branch: "main", event: "push", status: "completed", conclusion: "success", actor: "me", createdAt: Date.parse("2026-01-01T00:00:00Z"), updatedAt: Date.parse("2026-01-01T00:05:00Z"), url: "https://gh/run/1" });
    // sparse payloads: commit message first line as title, missing fields defaulted
    expect(toRunRow("o/r", { id: 2, head_commit: { message: "line one\nmore" }, status: "queued", created_at: "2026-01-01T00:00:00Z" })).toMatchObject({ workflow: "", title: "line one", branch: "", event: "", conclusion: null, actor: "", url: "", updatedAt: Date.parse("2026-01-01T00:00:00Z") });
    expect(toRunRow("o/r", { id: 3, status: "queued", created_at: "2026-01-01T00:00:00Z" }).title).toBe("");
  });

  test("jobs: GHAAR runner flag, queue wait, durations, steps", () => {
    const j = toJobView({
      id: 7, name: "Pest", status: "completed", conclusion: "success", runner_name: "ghaar-ab12", html_url: "u",
      created_at: "2026-01-01T00:00:00Z", started_at: "2026-01-01T00:00:40Z", completed_at: "2026-01-01T00:05:40Z",
      steps: [{ number: 1, name: "setup-php", status: "completed", conclusion: "success", started_at: "2026-01-01T00:00:45Z", completed_at: "2026-01-01T00:01:06Z" }, { number: 2, name: "test", status: "in_progress", started_at: "2026-01-01T00:01:06Z" }],
    });
    expect(j).toMatchObject({ id: 7, ghaar: true, waitSec: 40, durationSec: 300 });
    expect(j.steps).toEqual([
      { number: 1, name: "setup-php", status: "completed", conclusion: "success", startedAt: Date.parse("2026-01-01T00:00:45Z"), durationSec: 21 },
      { number: 2, name: "test", status: "in_progress", conclusion: null, startedAt: Date.parse("2026-01-01T00:01:06Z"), durationSec: null },
    ]);
    expect(toJobView({ id: 8, name: "queued", status: "queued" })).toMatchObject({ runner: null, ghaar: false, startedAt: null, durationSec: null, waitSec: null, steps: [], url: "", conclusion: null });
  });

  test("log: ##[group] sections, ungrouped lines, timestamps and ANSI colours stripped", () => {
    const log = [
      "﻿2026-01-01T00:00:01.1234567Z Current runner version: '2.339.1'",
      "2026-01-01T00:00:02.0000000Z ##[group]Run shivammathur/setup-php@v2",
      "2026-01-01T00:00:02.1000000Z \x1b[32;1m✓\x1b[0m PHP 8.4",
      "2026-01-01T00:00:03.0000000Z ##[endgroup]",
      "2026-01-01T00:00:04.0000000Z after",
      "",
      "2026-01-01T00:00:05.0000000Z ##[group]Run tests",
      "2026-01-01T00:00:06.0000000Z ok",
    ].join("\n");
    expect(parseLog(log)).toEqual([
      { title: "", lines: ["Current runner version: '2.339.1'"] },
      { title: "Run shivammathur/setup-php@v2", lines: ["✓ PHP 8.4"] },
      { title: "", lines: ["after"] },
      { title: "Run tests", lines: ["ok"] },
    ]);
    expect(parseLog("")).toEqual([]);
  });
});
