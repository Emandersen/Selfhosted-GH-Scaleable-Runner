import { describe, expect, test } from "bun:test";
import { GitHub, GitHubAuthError, GitHubRateLimitError, rateKey, GitHubError, isForkRun, latestRunnerAsset, parseGitHubJson } from "../src/github.ts";
import { buildRunArgs, limitFlags } from "../src/runner-spec.ts";
import type { Target } from "../src/types.ts";
import { FakeFetch, jsonRes } from "./helpers.ts";

const repo: Target = { id: 1, kind: "repo", name: "o/r", profileId: 1, credentialId: 1, maxConcurrency: 2, minWarm: 0, enabled: true, disabledReason: null, forkPolicy: "block", forkProfileId: null, labelAliases: [], acceptUnlabelled: false, priorityBranches: ["main", "master", "release/*"], dailyMinutes: 0, preferNodes: [], avoidNodes: [] };
const org: Target = { ...repo, id: 2, kind: "org", name: "acme" };
const rate = { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1700000000" };

describe("GitHub", () => {
  test("request headers, rate tracking, 204, errors", async () => {
    const f = new FakeFetch()
      .on("GET", /\/ok$/, () => jsonRes({ a: 1 }, 200, rate))
      .on("DELETE", /\/gone$/, () => new Response(null, { status: 204 }))
      .on("GET", /\/401$/, () => jsonRes({}, 401))
      .on("GET", /\/500$/, () => new Response("kaboom", { status: 500 }));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.request("tok", "/ok")).toEqual({ a: 1 });
    expect(gh.rate).toEqual({ remaining: 4999, limit: 5000, resetAt: 1700000000000 });
    const h = f.calls[0]!.init.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer tok");
    expect(h["Content-Type"]).toBeUndefined();
    expect(await gh.request("tok", "/gone", { method: "DELETE" })).toBeNull();
    await expect(gh.request("tok", "/401")).rejects.toBeInstanceOf(GitHubAuthError);
    const err = (await gh.request("tok", "/500").catch((e) => e)) as GitHubError;
    expect(err).toBeInstanceOf(GitHubError);
    expect(err.status).toBe(500);
    expect(err.message).toContain("kaboom");
  });

  test("finds queued jobs of a run missing from the status=queued listing (index lag) (#71)", async () => {
    // Live 2026-12-21: run listed as queued unfiltered, absent from ?status=queued for 12+ minutes.
    const f = new FakeFetch()
      .on("GET", /\/repos\/o\/r\/actions\/runs\?per_page=20$/, () => jsonRes({ workflow_runs: [{ id: 30, status: "queued", event: "workflow_dispatch", head_branch: "main" }] }))
      .on("GET", /\/repos\/o\/r\/actions\/runs\?status=queued/, () => jsonRes({ workflow_runs: [] }))
      .on("GET", /\/runs\/30\/jobs/, () => jsonRes({ jobs: [{ id: 300, run_id: 30, name: "plan", status: "queued", labels: ["self-hosted-autoscale"] }] }));
    const jobs = await new GitHub(f.fn, "https://api").listQueuedJobs(repo, "t");
    expect(jobs.map((j) => j.id)).toEqual([300]);
  });

  test("in-progress runs with queued matrix jobs are candidates; completed runs are not fetched (#71)", async () => {
    const f = new FakeFetch()
      .on("GET", /\/repos\/o\/r\/actions\/runs\?per_page=20$/, () =>
        jsonRes({
          workflow_runs: [
            { id: 40, status: "in_progress" },
            { id: 41, status: "completed" },
            { id: 42, status: "queued" }, // also in the filtered listing: fetched once
          ],
        }),
      )
      .on("GET", /\/repos\/o\/r\/actions\/runs\?status=queued/, () => jsonRes({ workflow_runs: [{ id: 42, status: "queued" }] }))
      .on("GET", /\/runs\/40\/jobs/, () =>
        jsonRes({
          jobs: [
            { id: 400, run_id: 40, name: "work (1)", status: "in_progress", labels: ["self-hosted-autoscale"] },
            { id: 401, run_id: 40, name: "work (2)", status: "queued", labels: ["self-hosted-autoscale"] },
          ],
        }),
      )
      .on("GET", /\/runs\/42\/jobs/, () => jsonRes({ jobs: [{ id: 420, run_id: 42, name: "b", status: "queued", labels: ["self-hosted-autoscale"] }] }));
    const jobs = await new GitHub(f.fn, "https://api").listQueuedJobs(repo, "t");
    expect(jobs.map((j) => j.id).sort()).toEqual([401, 420]);
    expect(f.calls.some((c) => c.url.includes("/runs/41/"))).toBe(false);
    expect(f.calls.filter((c) => c.url.includes("/runs/42/jobs"))).toHaveLength(1);
  });

  test("listQueuedJobs for a repo returns queued jobs only", async () => {
    const f = new FakeFetch()
      .on("GET", /\/repos\/o\/r\/actions\/runs\?per_page=20$/, () => jsonRes({ workflow_runs: [] }))
      .on("GET", /\/repos\/o\/r\/actions\/runs\?status=queued/, () => jsonRes({ workflow_runs: [{ id: 10, event: "push", head_branch: "main" }] }))
      .on("GET", /\/runs\/10\/jobs/, () =>
        jsonRes({
          jobs: [
            { id: 1, run_id: 10, name: "build", status: "queued", labels: ["self-hosted-autoscale"], created_at: "2026-01-01T00:00:00Z" },
            { id: 2, run_id: 10, name: "other", status: "queued", labels: ["ubuntu-latest"] },
            { id: 3, run_id: 10, name: "running", status: "in_progress", labels: ["self-hosted-autoscale"] },
          ],
        }),
      );
    const jobs = await new GitHub(f.fn, "https://api").listQueuedJobs(repo, "t");
    expect(jobs).toEqual([
      { id: 1, runId: 10, name: "build", repo: "o/r", labels: ["self-hosted-autoscale"], fork: false, branch: "main", event: "push", createdAt: Date.parse("2026-01-01T00:00:00Z") },
      { id: 2, runId: 10, name: "other", repo: "o/r", labels: ["ubuntu-latest"], fork: false, branch: "main", event: "push" },
    ]); // label matching is per target now (watcher.wants)
  });

  test("org repos are paginated, archived skipped, and cached", async () => {
    let now = 0;
    const page1 = Array.from({ length: 100 }, (_, i) => ({ full_name: `acme/r${i}`, archived: i === 0 }));
    const f = new FakeFetch()
      .on("GET", /\/orgs\/acme\/repos\?per_page=100&page=1/, () => jsonRes(page1))
      .on("GET", /\/orgs\/acme\/repos\?per_page=100&page=2/, () => jsonRes([{ full_name: "acme/last", archived: false }]));
    const gh = new GitHub(f.fn, "https://api", () => now);
    const repos = await gh.reposFor(org, "t");
    expect(repos).toHaveLength(100);
    expect(repos).not.toContain("acme/r0");
    expect(repos.at(-1)).toBe("acme/last");
    await gh.reposFor(org, "t");
    expect(f.calls).toHaveLength(2);
    now = 10 * 60 * 1000;
    await gh.reposFor(org, "t");
    expect(f.calls).toHaveLength(4);
    expect(await gh.reposFor(repo, "t")).toEqual(["o/r"]);
  });

  test("generateJitConfig: a stale registration with the same name (409) is removed and minted again", async () => {
    let minted = 0;
    let runners = [{ id: 9, name: "ghaar-1", busy: false }];
    const f = new FakeFetch()
      .on("POST", /generate-jitconfig$/, () => (++minted === 1 ? jsonRes({ message: "Already exists - A runner with the name ghaar-1 already exists." }, 409) : jsonRes({ encoded_jit_config: "JIT2" })))
      .on("GET", /actions\/runners\?name=ghaar-1$/, () => jsonRes({ runners }))
      .on("DELETE", /actions\/runners\/9$/, () => new Response(null, { status: 204 }));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.generateJitConfig(repo, "t", "ghaar-1", ["a"])).toBe("JIT2");
    expect(f.calls.map((c) => `${c.init.method ?? "GET"} ${c.url.replace("https://api", "")}`)).toEqual([
      "POST /repos/o/r/actions/runners/generate-jitconfig",
      "GET /repos/o/r/actions/runners?name=ghaar-1",
      "DELETE /repos/o/r/actions/runners/9",
      "POST /repos/o/r/actions/runners/generate-jitconfig",
    ]);
    // a busy runner with that name is a real conflict, and so is a name GitHub doesn't list: the 409 stands
    minted = 0;
    runners = [{ id: 9, name: "ghaar-1", busy: true }];
    await expect(gh.generateJitConfig(repo, "t", "ghaar-1", ["a"])).rejects.toThrow("409");
    minted = 0;
    runners = [];
    await expect(gh.generateJitConfig(repo, "t", "ghaar-1", ["a"])).rejects.toThrow("409");
    // other errors pass through untouched
    const g = new GitHub(new FakeFetch().on("POST", /generate-jitconfig$/, () => jsonRes({ message: "nope" }, 422)).fn, "https://api");
    await expect(g.generateJitConfig(repo, "t", "ghaar-1", ["a"])).rejects.toThrow("422");
  });

  test("jobLog fetches the plain-text log; errors carry the status", async () => {
    const f = new FakeFetch().on("GET", /jobs\/5\/logs$/, () => new Response("line1\nline2")).on("GET", /jobs\/6\/logs$/, () => new Response("gone", { status: 410 }));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.jobLog("t", "o/r", 5)).toBe("line1\nline2");
    expect((f.calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer t");
    await expect(gh.jobLog("t", "o/r", 6)).rejects.toThrow("410");
  });

  test("generateJitConfig for org and repo", async () => {
    const f = new FakeFetch().on("POST", /generate-jitconfig$/, () => jsonRes({ encoded_jit_config: "JIT" }));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.generateJitConfig(org, "t", "ghaar-1", ["a"])).toBe("JIT");
    expect(await gh.generateJitConfig(repo, "t", "ghaar-1", ["a"])).toBe("JIT");
    expect(f.calls[0]!.url).toBe("https://api/orgs/acme/actions/runners/generate-jitconfig");
    expect(f.calls[1]!.url).toBe("https://api/repos/o/r/actions/runners/generate-jitconfig");
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({ name: "ghaar-1", runner_group_id: 1, labels: ["a"], work_folder: "_work" });
    expect((f.calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  test("testToken", async () => {
    const f = new FakeFetch()
      .on("GET", /\/user$/, (_u, i) =>
        (i.headers as Record<string, string>).Authorization === "Bearer bad" ? jsonRes({}, 401) : jsonRes({ login: "me" }, 200, i.headers && (i.headers as any).Authorization === "Bearer classic" ? { "x-oauth-scopes": "repo" } : {}),
      )
      .on("GET", /\/orgs\/acme\/actions\/runners/, () => jsonRes({ runners: [] }))
      .on("GET", /\/repos\/o\/r\/actions\/runners/, () => jsonRes({}, 403));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.testToken("org", "acme", "classic")).toEqual({ ok: true, login: "me", scopes: "repo", message: "OK: me can manage runners on acme" });
    expect((await gh.testToken("org", "acme", "fine")).scopes).toBe("fine-grained");
    expect(await gh.testToken("org", "acme", "bad")).toEqual({ ok: false, message: "token rejected (HTTP 401)" });
    const r = await gh.testToken("repo", "o/r", "fine");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("403");
  });

  test("testToken for GitHub App installation tokens skips /user", async () => {
    const f = new FakeFetch().on("GET", /\/orgs\/acme\/actions\/runners/, () => jsonRes({ runners: [] })).on("GET", /\/repos\/o\/r\/actions\/runners/, () => jsonRes({}, 403));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.testToken("org", "acme", "ghs", true)).toEqual({ ok: true, message: "OK: the GitHub App can manage runners on acme" });
    expect((await gh.testToken("repo", "o/r", "ghs", true)).ok).toBe(false);
    expect(f.calls.some((c) => c.url.endsWith("/user"))).toBe(false);
  });

  test("default api base and clock", async () => {
    const f = new FakeFetch().on("GET", /^https:\/\/api\.github\.com\/orgs\/acme\/repos/, () => jsonRes([]));
    expect(await new GitHub(f.fn).reposFor(org, "t")).toEqual([]);
  });
});

describe("latestRunnerAsset", () => {
  const rel = {
    tag_name: "v2.320.0",
    assets: [
      { name: "actions-runner-osx-x64-2.320.0.tar.gz", browser_download_url: "u-osx" },
      { name: "actions-runner-linux-x64-2.320.0.tar.gz", browser_download_url: "u-linux" },
    ],
  };
  test("finds the linux asset", async () => {
    const f = new FakeFetch().on("GET", /releases\/latest/, () => jsonRes(rel));
    expect(await latestRunnerAsset(f.fn)).toEqual({ version: "2.320.0", url: "u-linux" });
    await expect(latestRunnerAsset(f.fn, "arm64")).rejects.toThrow("no linux-arm64 runner asset");
  });
  test("http error", async () => {
    const f = new FakeFetch().on("GET", /releases/, () => jsonRes({}, 503));
    await expect(latestRunnerAsset(f.fn)).rejects.toThrow("HTTP 503");
  });
});

describe("buildRunArgs", () => {
  const spec = {
    name: "ghaar-abc",
    kind: "standby" as const,
    profileId: 3,
    image: "img:1",
    entrypoint: "",
    extraFlags: "--memory 2g",
    hostTmp: "/tmp/ghaar/ghaar-abc/tmp",
    hostRunnerDir: "/srv/data/runners/ghaar-abc",
    hostDataDir: "/srv/data",
  };
  test("mounts, env, labels and never a JIT env var", () => {
    const a = buildRunArgs(spec);
    const joined = a.join(" ");
    expect(a.slice(0, 3)).toEqual(["-d", "--name", "ghaar-abc"]);
    expect(a.slice(-4)).toEqual(["--entrypoint", "/bin/bash", "img:1", "/hooks/runner-entrypoint.sh"]);
    for (const v of [
      "/tmp/ghaar/ghaar-abc/tmp:/tmp",
      "/tmp/ghaar/ghaar-abc/tmp:/tmp/ghaar/ghaar-abc/tmp",
      "/srv/data/runners/ghaar-abc:/workspace/actions-runner",
      "/tmp/ghaar/ghaar-abc/toolcache:/opt/hostedtoolcache ",
      "/srv/data/.cache/toolcache:/opt/hostedtoolcache-shared ",
      "/srv/data/.cache/pkg:/cache/pkg",
      "/var/run/docker.sock:/var/run/docker.sock",
      "/srv/data/hooks/docker-tmp-wrapper.sh:/usr/local/bin/docker:ro",
      "/srv/data/hooks/cleanup-tmp.sh:/hooks/cleanup-tmp.sh:ro",
    ])
      expect(`${joined} `).toContain(`-v ${v.trimEnd()} `);
    // The runner deletes and recreates dirs under _work at job start; a bind mount there fails with EBUSY.
    expect(a.filter((x, i) => a[i - 1] === "-v" && x.split(":")[1]!.startsWith("/workspace/actions-runner/"))).toEqual([]);
    for (const e of [
      "RUNNER_HOST_TMP=/tmp/ghaar/ghaar-abc/tmp",
      "RUNNER_CONTAINER_NAME=ghaar-abc",
      "ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/hooks/cleanup-tmp.sh",
      "RUNNER_TOOL_CACHE=/opt/hostedtoolcache",
      "GHAAR_SHARED_TOOLCACHE=/opt/hostedtoolcache-shared",
      "COMPOSER_CACHE_DIR=/cache/pkg/composer",
      "npm_config_cache=/cache/pkg/npm",
      "PIP_CACHE_DIR=/cache/pkg/pip",
      "GOMODCACHE=/cache/pkg/go",
    ])
      expect(joined).toContain(`-e ${e}`);
    expect(joined).toContain("--label ghaar.managed=1 --label ghaar.kind=standby --label ghaar.profile=3");
    expect(joined).toContain("--memory 2g");
    expect(joined).not.toMatch(/JIT/);
    expect(joined).not.toContain("RUNNER_ENTRYPOINT");
  });
  test("custom entrypoint passed as env", () => {
    expect(buildRunArgs({ ...spec, entrypoint: "apt-get update" }).join(" ")).toContain("-e RUNNER_ENTRYPOINT=apt-get update");
  });
});

describe("conditional requests (ETag)", () => {
  test("repeat GETs send If-None-Match and reuse the cached body on 304; 304s are counted as free", async () => {
    let etag = '"v1"';
    let body: unknown = { workflow_runs: [] };
    const f = new FakeFetch().on("GET", /actions\/runs/, (_u, init) => {
      const inm = (init.headers as Record<string, string>)["If-None-Match"];
      if (inm === etag) return new Response(null, { status: 304, headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1" } });
      return jsonRes(body, 200, { etag });
    });
    const gh = new GitHub(f.fn, "https://api");
    const path = "/repos/o/r/actions/runs?status=queued&per_page=50";
    expect(await gh.request("t", path)).toEqual({ workflow_runs: [] });
    expect((f.calls[0]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    expect(await gh.request("t", path)).toEqual({ workflow_runs: [] });
    expect((f.calls[1]!.init.headers as Record<string, string>)["If-None-Match"]).toBe('"v1"');
    expect(gh.stats).toEqual({ requests: 2, notModified: 1 });
    // content changes -> new ETag + body replace the cache
    etag = '"v2"';
    body = { workflow_runs: [{ id: 1 }] };
    expect(await gh.request("t", path)).toEqual({ workflow_runs: [{ id: 1 }] });
    expect(await gh.request("t", path)).toEqual({ workflow_runs: [{ id: 1 }] });
    expect(gh.stats).toEqual({ requests: 4, notModified: 2 });
  });

  test("non-GET requests are never conditional or cached; responses without ETag aren't cached", async () => {
    const f = new FakeFetch()
      .on("POST", /jit/, () => jsonRes({ encoded_jit_config: "x" }, 201, { etag: '"p"' }))
      .on("GET", /noetag/, () => jsonRes({ a: 1 }));
    const gh = new GitHub(f.fn, "https://api");
    await gh.request("t", "/jit", { method: "POST", body: "{}" });
    await gh.request("t", "/jit", { method: "POST", body: "{}" });
    await gh.request("t", "/noetag");
    await gh.request("t", "/noetag");
    for (const c of f.calls) expect((c.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
  });

  test("a 304 for a path we have no cache for is an error, and the cache is bounded (LRU)", async () => {
    let n = 0;
    const f = new FakeFetch()
      .on("GET", /\/stale/, () => new Response(null, { status: 304 }))
      .on("GET", /\/p\//, (u) => jsonRes({ u }, 200, { etag: `"${++n}"` }));
    const gh = new GitHub(f.fn, "https://api");
    await expect(gh.request("t", "/stale")).rejects.toThrow("GitHub 304");
    for (let i = 0; i <= 2000; i++) await gh.request("t", `/p/${i}`);
    f.calls.length = 0;
    await gh.request("t", "/p/0"); // evicted (oldest) -> unconditional
    await gh.request("t", "/p/2000"); // still cached -> conditional
    expect((f.calls[0]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    expect((f.calls[1]!.init.headers as Record<string, string>)["If-None-Match"]).toBe('"2001"');
  });
});

describe("requestsLastHour", () => {
  test("counts billed requests in a rolling hour, excluding free 304s", async () => {
    const clock = { now: 0 };
    let n = 0;
    const f = new FakeFetch().on("GET", /x/, (_u, i) =>
      (i.headers as Record<string, string>)["If-None-Match"] ? new Response(null, { status: 304 }) : jsonRes({}, 200, { etag: `"${++n}"` }),
    );
    const gh = new GitHub(f.fn, "https://api", () => clock.now);
    await gh.request("t", "/x");
    await gh.request("t", "/x"); // 304, free
    clock.now = 30 * 60_000;
    await gh.request("t", "/x2");
    expect(gh.requestsLastHour()).toBe(2);
    clock.now = 61 * 60_000;
    expect(gh.requestsLastHour()).toBe(1);
  });
});

describe("parseGitHubJson", () => {
  test("keeps ids beyond 2^53 exact as strings; leaves safe ids, other numbers and strings alone", () => {
    const raw = '{"id":3860578081412489217,"installation_id":9007199254740993,"run_id":12345,"count":3860578081412489217,"guid":"3860578081412489217","items":[{"id":42},{"id":1234567890123456789}]}';
    expect(parseGitHubJson(raw)).toEqual({
      id: "3860578081412489217",
      installation_id: "9007199254740993",
      run_id: 12345,
      count: 3860578081412489000, // not an id: plain JSON semantics
      guid: "3860578081412489217",
      items: [{ id: 42 }, { id: "1234567890123456789" }],
    });
    expect(parseGitHubJson('{"id":1000000000000000}')).toEqual({ id: 1000000000000000 }); // 16 digits but safe
  });

  test("request() uses it, so huge delivery ids survive a round trip", async () => {
    const f = new FakeFetch().on("GET", /deliveries/, () => new Response('[{"id":3860578081412489217}]', { status: 200 }));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.request("t", "/app/hook/deliveries")).toEqual([{ id: "3860578081412489217" }]);
  });
});

describe("limitFlags (#13)", () => {
  test("maps limits to docker run flags; swap capped to memory; empty = none", () => {
    expect(limitFlags()).toEqual([]);
    expect(limitFlags({ cpus: "2", memory: "8g", pidsLimit: 512, gpus: "all", shmSize: "1g" })).toEqual([
      "--cpus", "2", "--memory", "8g", "--memory-swap", "8g", "--pids-limit", "512", "--gpus", "all", "--shm-size", "1g",
    ]);
  });

  test("buildRunArgs places limit flags before user extra flags (so extra flags can still override)", () => {
    const a = buildRunArgs({ name: "ghaar-x", kind: "active", profileId: 1, image: "img", entrypoint: "", extraFlags: "--cpus 1", limits: { cpus: "4" }, hostTmp: "/t", hostRunnerDir: "/r", hostDataDir: "/d" });
    expect(a.indexOf("4")).toBeLessThan(a.lastIndexOf("1"));
    expect(a.join(" ")).toContain("--cpus 4");
  });
});

describe("fork detection (#12)", () => {
  test("isForkRun: only pull_request runs whose head repo differs", () => {
    expect(isForkRun({ id: 1, event: "pull_request", head_repository: { full_name: "evil/r" } }, "o/r")).toBe(true);
    expect(isForkRun({ id: 1, event: "pull_request", head_repository: { full_name: "o/r" } }, "o/r")).toBe(false);
    expect(isForkRun({ id: 1, event: "pull_request_target", head_repository: { full_name: "evil/r" } }, "o/r")).toBe(false);
    expect(isForkRun({ id: 1, event: "push", head_repository: { full_name: "o/r" } }, "o/r")).toBe(false);
    expect(isForkRun({ id: 1, event: "pull_request", head_repository: null }, "o/r")).toBe(false);
  });

  test("listQueuedJobs marks jobs of fork runs; runIsFork looks a run up", async () => {
    const f = new FakeFetch()
      .on("GET", /\/repos\/o\/r\/actions\/runs\?per_page=20$/, () => jsonRes({ workflow_runs: [] }))
      .on("GET", /\/repos\/o\/r\/actions\/runs\?status=queued/, () => jsonRes({ workflow_runs: [{ id: 11, event: "pull_request", head_repository: { full_name: "evil/r" } }] }))
      .on("GET", /\/runs\/11\/jobs/, () => jsonRes({ jobs: [{ id: 5, run_id: 11, name: "b", status: "queued", labels: ["self-hosted-autoscale"] }] }))
      .on("GET", /\/repos\/o\/r\/actions\/runs\/11$/, () => jsonRes({ id: 11, event: "pull_request", head_repository: { full_name: "evil/r" } }));
    const gh = new GitHub(f.fn, "https://api");
    expect((await gh.listQueuedJobs(repo, "t"))[0]!.fork).toBe(true);
    expect(await gh.runIsFork("t", "o/r", 11)).toBe(true);
  });
});

describe("isolated profile (#12)", () => {
  test("no docker socket, no docker wrapper, no shared host caches", () => {
    const spec = { name: "ghaar-x", kind: "active" as const, profileId: 1, image: "img", entrypoint: "", extraFlags: "", hostTmp: "/t", hostRunnerDir: "/r", hostDataDir: "/d" };
    const open = buildRunArgs(spec).join(" ");
    const iso = buildRunArgs({ ...spec, isolated: true }).join(" ");
    for (const m of ["/var/run/docker.sock", "docker-tmp-wrapper.sh", "/d/.cache/toolcache", "/d/.cache/pkg"]) {
      expect(open).toContain(m);
      expect(iso).not.toContain(m);
    }
    expect(iso).toContain("/r:/workspace/actions-runner");
    expect(iso).toContain("cleanup-tmp.sh");
  });
});

describe("compatibility defaults (#6)", () => {
  const spec = { name: "ghaar-x", kind: "active" as const, profileId: 1, image: "img", entrypoint: "", extraFlags: "", hostTmp: "/t", hostRunnerDir: "/r", hostDataDir: "/d" };
  test("non-isolated runners use host networking so services are reachable on localhost; isolated ones don't", () => {
    expect(buildRunArgs(spec).join(" ")).toContain("--network host");
    // root by default (hooks + handoff files assume it), before the profile's flags so a --user there wins
    const a = buildRunArgs({ ...spec, extraFlags: "--user 1001" });
    expect(a.indexOf("0:0")).toBeLessThan(a.indexOf("1001"));
    expect(a[a.indexOf("0:0") - 1]).toBe("--user");
    expect(buildRunArgs({ ...spec, isolated: true }).join(" ")).not.toContain("--network");
  });
  test("the tool cache is path-mapped for container jobs (-v /opt/hostedtoolcache:/__t)", () => {
    const env = (a: string[]) => a[a.findIndex((x) => x.startsWith("GHAAR_PATH_MAP="))]!;
    expect(env(buildRunArgs(spec))).toBe("GHAAR_PATH_MAP=/workspace/actions-runner=/r;/tmp=/t;/opt/hostedtoolcache=/toolcache;/opt/hostedtoolcache-shared=/d/.cache/toolcache");
    expect(env(buildRunArgs({ ...spec, isolated: true }))).toBe("GHAAR_PATH_MAP=/workspace/actions-runner=/r;/tmp=/t");
    expect(buildRunArgs({ ...spec, isolated: true }).join(" ")).not.toContain("GHAAR_SHARED_TOOLCACHE");
  });
});

describe("infra-failure re-run helpers (#18)", () => {
  test("findJobByRunner finds the job a runner actually ran; rerunJob posts the rerun", async () => {
    const f = new FakeFetch()
      .on("GET", /\/repos\/o\/r\/actions\/runs\?per_page=10$/, () => jsonRes({ workflow_runs: [{ id: 1 }, { id: 2 }] }))
      .on("GET", /\/runs\/1\/jobs/, () => jsonRes({ jobs: [{ id: 10, status: "completed", runner_name: "other" }] }))
      .on("GET", /\/runs\/2\/jobs/, () => jsonRes({ jobs: [{ id: 20, status: "in_progress", runner_name: "ghaar-x" }, { id: 21, status: "queued", runner_name: null }] }))
      .on("POST", /\/actions\/jobs\/20\/rerun$/, () => new Response(null, { status: 201 }));
    const gh = new GitHub(f.fn, "https://api");
    expect(await gh.findJobByRunner("t", repo, "ghaar-x")).toEqual({ id: 20, repo: "o/r", status: "in_progress" });
    expect(await gh.findJobByRunner("t", repo, "ghaar-none")).toBeNull();
    await gh.rerunJob("t", "o/r", 20);
    expect(f.calls.at(-1)!.url).toBe("https://api/repos/o/r/actions/jobs/20/rerun");
  });
});

describe("sibling limits env (#52)", () => {
  const spec = { name: "ghaar-x", kind: "active" as const, profileId: 1, image: "img", entrypoint: "", extraFlags: "", hostTmp: "/t", hostRunnerDir: "/r", hostDataDir: "/d" };
  test("buildRunArgs passes GHAAR_SIBLING_LIMITS from profile limits (not for isolated profiles or no limits)", () => {
    expect(buildRunArgs({ ...spec, limits: { cpus: "2", memory: "4g" } })).toContain("GHAAR_SIBLING_LIMITS=--cpus 2 --memory 4g --memory-swap 4g");
    expect(buildRunArgs(spec).some((a) => a.startsWith("GHAAR_SIBLING_LIMITS"))).toBe(false);
    expect(buildRunArgs({ ...spec, limits: { cpus: "2" }, isolated: true }).some((a) => a.startsWith("GHAAR_SIBLING_LIMITS"))).toBe(false);
  });
});

describe("rate limits (#68)", () => {
  test("rate-limit headers recorded per credential", async () => {
    let now = 1_000_000;
    const f = new FakeFetch().on("GET", /\/a$/, (_u, init) => {
      const tok = (init.headers as Record<string, string>).Authorization;
      return jsonRes({}, 200, tok === "Bearer app" ? { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "2000" } : { "x-ratelimit-remaining": "12", "x-ratelimit-limit": "60", "x-ratelimit-reset": "3000" });
    });
    const gh = new GitHub(f.fn, "https://api", () => now);
    await gh.request("app", "/a");
    await gh.request("pat", "/a");
    expect(gh.rates.get(rateKey("app"))).toEqual({ remaining: 4000, limit: 5000, resetAt: 2_000_000, seenAt: now });
    expect(gh.rates.get(rateKey("pat"))).toMatchObject({ remaining: 12, limit: 60 });
    expect(rateKey("app")).toMatch(/^[0-9a-f]{12}$/);
    expect([...gh.rates.keys()].join()).not.toContain("app"); // tokens are never stored
    expect(gh.rate.remaining).toBe(12); // last seen, for the global backoff
  });

  test("secondary rate limit (403/429 + retry-after) blocks that credential until then; primary exhaustion until reset", async () => {
    let now = 1_000_000;
    let mode = "secondary";
    const f = new FakeFetch().on("GET", /\/x$/, () =>
      mode === "secondary"
        ? jsonRes({ message: "You have exceeded a secondary rate limit" }, 403, { "retry-after": "30" })
        : mode === "429"
          ? jsonRes({}, 429)
          : mode === "exhausted"
            ? jsonRes({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1900" })
            : jsonRes({ ok: 1 }),
    );
    const gh = new GitHub(f.fn, "https://api", () => now);
    const err: any = await gh.request("t", "/x").catch((e) => e);
    expect(err).toBeInstanceOf(GitHubRateLimitError);
    expect(err.retryAt).toBe(now + 30_000);
    const calls = f.calls.length;
    await expect(gh.request("t", "/x")).rejects.toThrow("waiting until"); // refused locally, no API call
    expect(f.calls.length).toBe(calls);
    expect(await gh.request("other", "/x").catch((e) => e.retryAt)).toBe(now + 30_000); // other credentials hit it too, separately
    now += 31_000;
    mode = "ok";
    expect(await gh.request("t", "/x")).toEqual({ ok: 1 }); // back after retry-after
    expect(gh.blocked.has(rateKey("t"))).toBe(false);
    mode = "429";
    expect(((await gh.request("t", "/x").catch((e) => e)) as any).retryAt).toBe(now + 60_000); // no retry-after: a minute
    now += 61_000;
    mode = "exhausted";
    expect(((await gh.request("t", "/x").catch((e) => e)) as any).retryAt).toBe(1_900_000); // until the reset
  });
});
