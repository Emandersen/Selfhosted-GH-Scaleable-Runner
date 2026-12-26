/**
 * Actions run viewer (#82): GitHub's workflow runs → jobs → steps, with the job log split into its
 * ::group:: sections. Pure mapping/parsing here; the server fetches (ETag-cached GitHub requests).
 */
export interface RunRow {
  id: number;
  repo: string;
  workflow: string;
  title: string;
  branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  actor: string;
  createdAt: number;
  updatedAt: number;
  url: string;
}

export interface StepView {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: number | null;
  durationSec: number | null;
}

export interface JobView {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  runner: string | null;
  /** Ran on a GHAAR runner (name starts with ghaar-). */
  ghaar: boolean;
  startedAt: number | null;
  durationSec: number | null;
  /** Seconds between the job being created and starting (queue + runner start). */
  waitSec: number | null;
  steps: StepView[];
  url: string;
}

type Json = Record<string, any>;
const ts = (v: string | null | undefined) => (v ? Date.parse(v) : null);
const secs = (a: number | null, b: number | null) => (a !== null && b !== null ? Math.max(0, Math.round((b - a) / 1000)) : null);

export function toRunRow(repo: string, r: Json): RunRow {
  return {
    id: r.id,
    repo,
    workflow: r.name ?? "",
    title: r.display_title ?? r.head_commit?.message?.split("\n")[0] ?? "",
    branch: r.head_branch ?? "",
    event: r.event ?? "",
    status: r.status,
    conclusion: r.conclusion ?? null,
    actor: r.actor?.login ?? "",
    createdAt: Date.parse(r.created_at),
    updatedAt: Date.parse(r.updated_at ?? r.created_at),
    url: r.html_url ?? "",
  };
}

export function toJobView(j: Json): JobView {
  const started = ts(j.started_at);
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion ?? null,
    runner: j.runner_name ?? null,
    ghaar: /^ghaar-/.test(j.runner_name ?? ""),
    startedAt: started,
    durationSec: secs(started, ts(j.completed_at)),
    waitSec: secs(ts(j.created_at), started),
    steps: ((j.steps ?? []) as Json[]).map((s) => ({ number: s.number, name: s.name, status: s.status, conclusion: s.conclusion ?? null, startedAt: ts(s.started_at), durationSec: secs(ts(s.started_at), ts(s.completed_at)) })),
    url: j.html_url ?? "",
  };
}

export interface LogSection {
  title: string;
  lines: string[];
}

const ANSI = /\x1b\[[0-9;]*m/g;
const STAMP = /^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /;

/** A job log → sections: text between ##[group]Title and ##[endgroup] is one section; the rest is ungrouped. */
export function parseLog(text: string): LogSection[] {
  const out: LogSection[] = [];
  let cur: LogSection | null = null;
  let loose: LogSection | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(STAMP, "").replace(ANSI, "");
    if (!line) continue;
    const g = /^##\[group\](.*)$/.exec(line);
    if (g) {
      cur = { title: g[1]!, lines: [] };
      out.push(cur);
      loose = null;
    } else if (line === "##[endgroup]") cur = null;
    else if (cur) cur.lines.push(line);
    else {
      if (!loose) out.push((loose = { title: "", lines: [] }));
      loose.lines.push(line);
    }
  }
  return out;
}
