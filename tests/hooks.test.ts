import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

// Bun can't measure bash coverage, so these are behavioural tests of every branch.
const ROOT = join(import.meta.dir, "..");
const script = (p: string) => join(ROOT, p);

async function sh(file: string, args: string[], env: Record<string, string>, opts: { timeoutMs?: number; onStart?: () => void } = {}) {
  const proc = Bun.spawn(["bash", file, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  opts.onStart?.();
  const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? 5000);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { out, err, code };
}

/** A stub "docker" that records each invocation's argv (one arg per line, "---" between calls). */
function stubDocker(dir: string): { bin: string; calls: () => string[][] } {
  const log = join(dir, "calls.log");
  const bin = join(dir, "docker-stub");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash\nfor a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done\necho --- >> "${log}"\nif [ "$1" = ps ]; then printf '%b' "$PS_OUT"; fi\n`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("---\n")
            .filter(Boolean)
            .map((c) => c.trimEnd().split("\n"))
        : [],
  };
}

const restore: string[] = [];
afterEach(() => {
  for (const d of restore.splice(0)) if (existsSync(d)) chmodSync(d, 0o755);
});

describe("runner-entrypoint.sh", () => {
  const ep = script("hooks/runner-entrypoint.sh");

  function runnerDir() {
    const d = tempDir();
    writeFileSync(join(d, "run.sh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${d}/args"\nprintf '%s' "\${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:-unset}" > "${d}/icu"\n`);
    chmodSync(join(d, "run.sh"), 0o755);
    return d;
  }

  test("waits for .jit, deletes it, execs run.sh --jitconfig", async () => {
    const d = runnerDir();
    const jit = join(d, ".jit");
    const r = await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: jit, GHAAR_POLL_SECONDS: "0.05" }, {
      onStart: () => setTimeout(() => writeFileSync(jit, "ENCODED=="), 150),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("[ghaar] standby: waiting for JIT config");
    expect(r.out).toContain("[ghaar] JIT config received");
    expect(readFileSync(join(d, "args"), "utf8")).toBe("--jitconfig\nENCODED==\n");
    expect(existsSync(jit)).toBe(false);
  });

  test("seeds a private tool cache with links to complete shared versions only", async () => {
    const d = runnerDir();
    const shared = tempDir();
    const priv = join(tempDir(), "tc");
    mkdirSync(join(shared, "node", "26.1.0", "x64"), { recursive: true });
    writeFileSync(join(shared, "node", "26.1.0", "x64.complete"), "");
    mkdirSync(join(shared, "node", "27.0.0", "x64"), { recursive: true }); // being written: no .complete
    mkdirSync(join(shared, "go", "1.0.0"), { recursive: true });
    writeFileSync(join(shared, "go", "1.0.0", "x64.complete"), ""); // marker without its dir: skipped
    const jit = join(d, ".jit");
    writeFileSync(jit, "J");
    const r = await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: jit, GHAAR_SHARED_TOOLCACHE: shared, RUNNER_TOOL_CACHE: priv });
    expect(r.code).toBe(0);
    expect(readlinkSync(join(priv, "node", "26.1.0", "x64"))).toBe(join(shared, "node", "26.1.0", "x64"));
    expect(existsSync(join(priv, "node", "26.1.0", "x64.complete"))).toBe(true);
    expect(existsSync(join(priv, "node", "27.0.0"))).toBe(false);
    expect(existsSync(join(priv, "go"))).toBe(false);
    // no shared cache (isolated profiles): nothing seeded, runner still starts
    writeFileSync(jit, "J");
    const priv2 = join(tempDir(), "tc");
    expect((await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: jit, RUNNER_TOOL_CACHE: priv2 })).code).toBe(0);
    expect(existsSync(priv2)).toBe(false);
  });

  test("maps the container's hostname to loopback once; reports when /etc/hosts isn't writable", async () => {
    const d = runnerDir();
    const bin = tempDir();
    writeFileSync(join(bin, "hostname"), "#!/usr/bin/env bash\necho myhost\n");
    writeFileSync(join(bin, "sudo"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(join(bin, "hostname"), 0o755);
    chmodSync(join(bin, "sudo"), 0o755);
    const hosts = join(tempDir(), "hosts");
    writeFileSync(hosts, "127.0.0.1\tlocalhost\n127.0.0.1\tmyhost-other\n");
    const jit = join(d, ".jit");
    const env = { PATH: `${bin}:${process.env.PATH}`, GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: jit, GHAAR_HOSTS_FILE: hosts };
    writeFileSync(jit, "J");
    expect((await sh(ep, [], env)).code).toBe(0);
    writeFileSync(jit, "J");
    expect((await sh(ep, [], env)).code).toBe(0); // already mapped: not added twice
    expect(readFileSync(hosts, "utf8")).toBe("127.0.0.1\tlocalhost\n127.0.0.1\tmyhost-other\n127.0.0.1\tmyhost\n");
    if (process.getuid?.() !== 0) {
      chmodSync(hosts, 0o444);
      writeFileSync(join(hosts + "-x"), "");
      const ro = join(tempDir(), "hosts");
      writeFileSync(ro, "");
      chmodSync(ro, 0o444);
      writeFileSync(jit, "J");
      const r = await sh(ep, [], { ...env, GHAAR_HOSTS_FILE: ro });
      expect(r.code).toBe(0);
      expect(r.out).toContain(`[ghaar] could not map hostname myhost in ${ro}`);
    }
  });

  test("ignores an empty .jit until it has content", async () => {
    const d = runnerDir();
    const jit = join(d, ".jit");
    writeFileSync(jit, "");
    const r = await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: jit, GHAAR_POLL_SECONDS: "0.05" }, {
      onStart: () => setTimeout(() => writeFileSync(jit, "X"), 150),
    });
    expect(r.code).toBe(0);
    expect(readFileSync(join(d, "args"), "utf8")).toBe("--jitconfig\nX\n");
  });

  test("RUNNER_ENTRYPOINT success and failure both continue", async () => {
    for (const [cmd, failed] of [[`touch ran`, false], [`touch ran; exit 3`, true]] as const) {
      const d = runnerDir();
      const jit = join(d, ".jit");
      writeFileSync(jit, "J");
      const r = await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: jit, RUNNER_ENTRYPOINT: cmd });
      expect(r.code).toBe(0);
      expect(r.out).toContain("[ghaar] running RUNNER_ENTRYPOINT");
      expect(r.out.includes("exited non-zero, continuing")).toBe(failed);
      expect(existsSync(join(d, "ran"))).toBe(true);
      expect(existsSync(join(d, "args"))).toBe(true);
    }
  });

  test("falls back to invariant globalization only when libicu is missing", async () => {
    // stub ldconfig on PATH: one image with libicu, one without
    for (const [hasIcu, expected] of [[true, "unset"], [false, "1"]] as const) {
      const d = runnerDir();
      const bin = tempDir();
      writeFileSync(join(bin, "ldconfig"), `#!/usr/bin/env bash\n${hasIcu ? "echo '\tlibicuuc.so.74 (libc6,x86-64) => /usr/lib/libicuuc.so.74'" : "echo '\tlibc.so.6'"}\n`);
      chmodSync(join(bin, "ldconfig"), 0o755);
      writeFileSync(join(d, ".jit"), "J");
      const r = await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: join(d, ".jit"), PATH: `${bin}:${process.env.PATH}` });
      expect(r.code).toBe(0);
      expect(readFileSync(join(d, "icu"), "utf8")).toBe(expected);
      expect(r.out.includes("libicu not found")).toBe(!hasIcu);
    }
    // an explicit setting from the profile/image is respected
    const d = runnerDir();
    writeFileSync(join(d, ".jit"), "J");
    await sh(ep, [], { GHAAR_RUNNER_DIR: d, GHAAR_JIT_FILE: join(d, ".jit"), DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "0" });
    expect(readFileSync(join(d, "icu"), "utf8")).toBe("0");
  });  test("missing runner dir exits 1", async () => {
    const r = await sh(ep, [], { GHAAR_RUNNER_DIR: join(tempDir(), "nope") });
    expect(r.code).toBe(1);
    expect(r.out).toContain("[ghaar] runner dir missing");
  });
});

describe("cleanup-tmp.sh", () => {
  const cl = script("hooks/cleanup-tmp.sh");

  test("wipes everything except the nested mountpoint and its ancestor chain", async () => {
    const d = tempDir();
    const keep = join(d, "ghr", "ghaar-x", "tmp");
    mkdirSync(join(keep, "inner"), { recursive: true });
    writeFileSync(join(keep, "inner", "f"), "keep");
    writeFileSync(join(d, "ghr", "sibling"), "x");
    mkdirSync(join(d, "ghr", "ghaar-x", "other"), { recursive: true });
    mkdirSync(join(d, "nested", "deep"), { recursive: true });
    writeFileSync(join(d, "nested", "deep", "f"), "x");
    writeFileSync(join(d, ".hidden"), "x");
    writeFileSync(join(d, "plain"), "x");
    const r = await sh(cl, [], { GHAAR_CLEANUP_DIR: `${d}/`, RUNNER_HOST_TMP: keep });
    expect(r.code).toBe(0);
    expect(r.out).toContain("[ghaar] cleanup: tmp wiped");
    expect(readdirSync(d)).toEqual(["ghr"]);
    expect(readdirSync(join(d, "ghr"))).toEqual(["ghaar-x"]);
    expect(readdirSync(join(d, "ghr", "ghaar-x"))).toEqual(["tmp"]);
    expect(readFileSync(join(keep, "inner", "f"), "utf8")).toBe("keep");
  });

  test("promotes newly installed complete tool versions into the shared cache, atomically and only once", async () => {
    const d = tempDir();
    const shared = tempDir();
    const priv = tempDir();
    const mk = (root: string, tool: string, ver: string, complete = true) => {
      mkdirSync(join(root, tool, ver, "x64", "bin"), { recursive: true });
      writeFileSync(join(root, tool, ver, "x64", "bin", "t"), ver);
      if (complete) writeFileSync(join(root, tool, ver, "x64.complete"), "");
    };
    mk(priv, "node", "26.1.0"); // new: promoted
    mk(priv, "node", "27.0.0", false); // install never finished: skipped
    mk(shared, "python", "3.13.0");
    mkdirSync(join(priv, "python", "3.13.0"), { recursive: true });
    symlinkSync(join(shared, "python", "3.13.0", "x64"), join(priv, "python", "3.13.0", "x64")); // seeded link: skipped
    writeFileSync(join(priv, "python", "3.13.0", "x64.complete"), "");
    mk(shared, "go", "1.24.0");
    mk(priv, "go", "1.24.0"); // someone else promoted it first: skipped
    writeFileSync(join(priv, "go", "stray.complete"), ""); // marker without a dir: skipped
    mkdirSync(join(priv, "ruby", "3.4.0", "x64"), { recursive: true });
    writeFileSync(join(priv, "ruby", "3.4.0", "x64.complete"), "");
    mkdirSync(join(shared, "ruby", "3.4.0", "x64", "busy"), { recursive: true }); // lost a race: dir exists, no marker yet
    const r = await sh(cl, [], { GHAAR_CLEANUP_DIR: d, GHAAR_SHARED_TOOLCACHE: shared, RUNNER_TOOL_CACHE: priv });
    expect(r.code).toBe(0);
    expect(readFileSync(join(shared, "node", "26.1.0", "x64", "bin", "t"), "utf8")).toBe("26.1.0");
    expect(existsSync(join(shared, "node", "26.1.0", "x64.complete"))).toBe(true);
    expect(r.out).toContain("[ghaar] toolcache: shared node/26.1.0/x64");
    expect(existsSync(join(shared, "node", "27.0.0"))).toBe(false);
    expect(lstatSync(join(shared, "python", "3.13.0", "x64")).isSymbolicLink()).toBe(false);
    expect(r.out).not.toContain("python");
    expect(existsSync(join(shared, "ruby", "3.4.0", "x64.complete"))).toBe(false);
    expect(readdirSync(join(shared, "ruby", "3.4.0")).filter((f) => f.startsWith(".ghaar-"))).toEqual([]);
    // no shared cache configured: cleanup still succeeds
    expect((await sh(cl, [], { GHAAR_CLEANUP_DIR: d, RUNNER_TOOL_CACHE: priv })).code).toBe(0);
  });

  test("without RUNNER_HOST_TMP everything goes", async () => {
    const d = tempDir();
    mkdirSync(join(d, "a", "b"), { recursive: true });
    writeFileSync(join(d, ".x"), "");
    const r = await sh(cl, [], { GHAAR_CLEANUP_DIR: d });
    expect(r.code).toBe(0);
    expect(readdirSync(d)).toEqual([]);
  });

  test("refuses '/', empty-ish and missing dirs, still exit 0", async () => {
    for (const dir of ["/", join(tempDir(), "missing")]) {
      const r = await sh(cl, [], { GHAAR_CLEANUP_DIR: dir });
      expect(r.code).toBe(0);
      expect(r.out).toContain("refusing");
    }
  });

  /** Dir holding a fake `sudo`: `ok` = passwordless sudo that fixes perms then runs the command; `deny` = no sudo rights. */
  function fakeSudo(mode: "ok" | "deny") {
    const d = tempDir();
    const body =
      mode === "deny"
        ? "exit 1"
        : `[ "$2" = true ] && exit 0\nprintf "%s\\n" "$*" >> "${d}/sudo.log"\nshift\nchmod -R u+w "\${@: -1}"\nexec "$@"`;
    writeFileSync(join(d, "sudo"), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(d, "sudo"), 0o755);
    return d;
  }
  function lockedTree() {
    const d = tempDir();
    const locked = join(d, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "f"), "x");
    chmodSync(locked, 0o500);
    restore.push(locked);
    return { d, locked };
  }
  const nonRoot = process.getuid?.() !== 0;

  test("exits 0 even when rm fails and sudo is unavailable", async () => {
    const { d, locked } = lockedTree();
    const r = await sh(cl, [], { GHAAR_CLEANUP_DIR: d, PATH: `${fakeSudo("deny")}:${process.env.PATH}` });
    expect(r.code).toBe(0);
    if (nonRoot) expect(r.out).toContain(`could not remove ${locked}`);
  });

  test("retries root-owned files with sudo -n", async () => {
    const { d, locked } = lockedTree();
    const s = fakeSudo("ok");
    const r = await sh(cl, [], { GHAAR_CLEANUP_DIR: d, PATH: `${s}:${process.env.PATH}` });
    expect(r.code).toBe(0);
    expect(existsSync(locked)).toBe(false);
    if (nonRoot) expect(readFileSync(join(s, "sudo.log"), "utf8")).toBe(`-n rm -rf -- ${locked}\n`);
  });
});

describe("docker-tmp-wrapper.sh", () => {
  const wr = script("hooks/docker-tmp-wrapper.sh");
  async function run(args: string[], env: Record<string, string> = {}) {
    const d = tempDir();
    const stub = stubDocker(d);
    const r = await sh(wr, args, { GHAAR_REAL_DOCKER: stub.bin, RUNNER_HOST_TMP: "/host/t", ...env });
    expect(r.code).toBe(0);
    return stub.calls()[0]!;
  }

  test("LAN cache (#21): job containers get GitHub's ACTIONS_RESULTS_URL back from the renamed variable", async () => {
    const d = tempDir();
    const log = join(d, "env.log");
    const bin = join(d, "docker-env");
    writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s|%s\\n' "\${ACTIONS_RESULTS_URL-unset}" "$*" >> "${log}"\n`);
    chmodSync(bin, 0o755);
    const env = { GHAAR_REAL_DOCKER: bin, ACTIONS_RESULTS_URL: "http://tok.ghaar-cache:8080/", GHAAR_RESULTS_URL__: "https://results.github/" };
    expect((await sh(wr, ["exec", "-i", "-e", "GHAAR_RESULTS_URL__", "-e", "HOME", "ctr", "node", "x.js"], env)).code).toBe(0);
    expect((await sh(wr, ["create", "-e", "GHAAR_RESULTS_URL__=https://x/", "img"], env)).code).toBe(0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines[0]).toBe("https://results.github/|exec -i -e ACTIONS_RESULTS_URL -e HOME ctr node x.js");
    expect(lines[1]).toStartWith("https://results.github/|create");
    expect(lines[1]).toContain("-e ACTIONS_RESULTS_URL=https://x/ img");
    // not patched (LAN cache off): the environment and args pass through untouched
    expect((await sh(wr, ["exec", "-e", "ACTIONS_RESULTS_URL", "ctr", "true"], { GHAAR_REAL_DOCKER: bin, ACTIONS_RESULTS_URL: "https://gh/" })).code).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")[2]).toBe("https://gh/|exec -e ACTIONS_RESULTS_URL ctr true");
  });

  test("egress audit (#61): siblings resolve via GHAAR unless they set DNS or use the host network", async () => {
    const env = { GHAAR_SIBLING_DNS: "172.17.0.1" };
    expect(await run(["run", "img"], env)).toEqual(["run", "--dns", "172.17.0.1", "img"]);
    expect(await run(["create", "--dns", "8.8.8.8", "img"], env)).toEqual(["create", "--dns", "8.8.8.8", "img"]);
    expect(await run(["run", "--dns=1.1.1.1", "img"], env)).toEqual(["run", "--dns=1.1.1.1", "img"]);
    expect(await run(["run", "--network", "host", "img"], env)).toEqual(["run", "--network", "host", "img"]);
    expect(await run(["run", "--net=host", "img"], env)).toEqual(["run", "--net=host", "img"]);
    expect(await run(["run", "--network", "mynet", "img"], env)).toEqual(["run", "--dns", "172.17.0.1", "--network", "mynet", "img"]);
    expect(await run(["run", "img"])).toEqual(["run", "img"]); // not audited
  });

  test("networks and volumes a job creates are labelled for the cleanup check (#62)", async () => {
    const env = { RUNNER_CONTAINER_NAME: "ghaar-a" };
    expect(await run(["network", "create", "github_network_1"], env)).toEqual(["network", "create", "--label", "ghaar.parent=ghaar-a", "github_network_1"]);
    expect(await run(["volume", "create", "v1"], env)).toEqual(["volume", "create", "--label", "ghaar.parent=ghaar-a", "v1"]);
    expect(await run(["network", "ls"], env)).toEqual(["network", "ls"]);
    expect(await run(["volume", "create", "v2"])).toEqual(["volume", "create", "v2"]); // outside a runner: untouched
  });

  test("rewrites -v only before the image; injects parent label", async () => {
    expect(await run(["run", "-v", "/tmp:/x", "img", "cmd", "-v", "/tmp:/y"], { RUNNER_CONTAINER_NAME: "ghaar-a" })).toEqual([
      "run", "--label", "ghaar.parent=ghaar-a", "-v", "/host/t:/x", "img", "cmd", "-v", "/tmp:/y",
    ]);
  });

  test("--volume=, -v=, --mount and --mount= forms", async () => {
    expect(await run(["run", "--volume=/tmp/sub:/x:ro", "-v=/tmp:/z", "--mount", "type=bind,source=/tmp,target=/x", "--mount=src=/tmp/a,dst=/b", "img"])).toEqual([
      "run", "--volume=/host/t/sub:/x:ro", "-v=/host/t:/z", "--mount", "type=bind,source=/host/t,target=/x", "--mount=src=/host/t/a,dst=/b", "img",
    ]);
  });

  test("valued options before the mounts (the runner's container-job create) are not mistaken for the image (#6)", async () => {
    const map = "/workspace/actions-runner=/h/runner;/tmp=/h/tmp;/opt/hostedtoolcache=/h/tc";
    expect(
      await run(
        ["create", "--name", "abc_node22alpine", "--label", "211f8e", "--workdir", "/__w/r/r", "--network", "github_network_1", "-e", "HOME=/github/home",
          "-v", "/workspace/actions-runner/externals:/__e", "-v", "/opt/hostedtoolcache:/__t", "--entrypoint", "tail", "node:22-alpine", "-f", "/dev/null"],
        { GHAAR_PATH_MAP: map },
      ),
    ).toEqual([
      "create", "--name", "abc_node22alpine", "--label", "211f8e", "--workdir", "/__w/r/r", "--network", "github_network_1", "-e", "HOME=/github/home",
      "-v", "/h/runner/externals:/__e", "-v", "/h/tc:/__t", "--entrypoint", "tail", "node:22-alpine", "-f", "/dev/null",
    ]);
  });

  test("boolean flags (long, short and bundled) don't swallow the next argument", async () => {
    expect(await run(["run", "-it", "--rm", "-d", "--init", "--privileged", "-v", "/tmp:/x", "img", "-v", "/tmp:/y"])).toEqual([
      "run", "-it", "--rm", "-d", "--init", "--privileged", "-v", "/host/t:/x", "img", "-v", "/tmp:/y",
    ]);
    expect(await run(["run", "-dit", "--name=n", "-v", "/tmp:/x", "img"])).toEqual(["run", "-dit", "--name=n", "-v", "/host/t:/x", "img"]);
  });  test("GHAAR_SIBLING_LIMITS are injected into run/create, not other commands, and never override explicit flags (#52)", async () => {
    const lim = { GHAAR_SIBLING_LIMITS: "--cpus 2 --memory 8g --memory-swap 8g" };
    expect(await run(["run", "--rm", "img"], lim)).toEqual(["run", "--cpus", "2", "--memory", "8g", "--memory-swap", "8g", "--rm", "img"]);
    expect(await run(["create", "--memory=1g", "--cpus", "4", "img"], lim)).toEqual(["create", "--memory-swap", "8g", "--memory=1g", "--cpus", "4", "img"]);
    expect(await run(["ps", "-a"], lim)).toEqual(["ps", "-a"]);
    expect(await run(["run", "img"], { GHAAR_SIBLING_LIMITS: "" })).toEqual(["run", "img"]);
  });  test("named volumes, non-matching and prefix-lookalike paths are untouched", async () => {
    expect(await run(["create", "-v", "vol:/x", "-v", "/tmpfoo:/y", "-v", "/srv:/z", "--rm", "img"])).toEqual([
      "create", "-v", "vol:/x", "-v", "/tmpfoo:/y", "-v", "/srv:/z", "--rm", "img",
    ]);
  });

  test("container run and global options with values", async () => {
    expect(await run(["--context", "foo", "-D", "container", "run", "-v", "/tmp:/x", "img"], { RUNNER_CONTAINER_NAME: "ghaar-b" })).toEqual([
      "--context", "foo", "-D", "container", "run", "--label", "ghaar.parent=ghaar-b", "-v", "/host/t:/x", "img",
    ]);
  });

  test("non-run commands pass through untouched without a label", async () => {
    expect(await run(["ps", "-a", "-v", "/tmp:/x"], { RUNNER_CONTAINER_NAME: "ghaar-a" })).toEqual(["ps", "-a", "-v", "/tmp:/x"]);
    expect(await run(["container", "ls"], { RUNNER_CONTAINER_NAME: "ghaar-a" })).toEqual(["container", "ls"]);
  });

  test("'--' stops rewriting", async () => {
    expect(await run(["run", "--rm", "--", "img", "-v", "/tmp:/x"])).toEqual(["run", "--rm", "--", "img", "-v", "/tmp:/x"]);
  });

  test("GHAAR_PATH_MAP: most specific entry first, empty entries skipped", async () => {
    const map = ";/workspace/actions-runner/_work/_actions=/h/actions;/workspace/actions-runner=/h/runner;/tmp=/h/tmp";
    expect(
      await run(["run", "-v", "/workspace/actions-runner/_work/_actions/x:/a", "-v", "/workspace/actions-runner/_work/r:/w", "-v", "/tmp:/t", "img"], { GHAAR_PATH_MAP: map }),
    ).toEqual(["run", "-v", "/h/actions/x:/a", "-v", "/h/runner/_work/r:/w", "-v", "/h/tmp:/t", "img"]);
  });

  test("defaults /tmp to /tmp when RUNNER_HOST_TMP is unset", async () => {
    const d = tempDir();
    const stub = stubDocker(d);
    await sh(wr, ["run", "-v", "/tmp:/x", "img"], { GHAAR_REAL_DOCKER: stub.bin });
    expect(stub.calls()[0]).toEqual(["run", "-v", "/tmp:/x", "img"]);
  });
});

describe("kill-all.sh", () => {
  const ka = script("kill-all.sh");

  test("removes deduplicated containers and wipes only ghaar-* tmp dirs", async () => {
    const d = tempDir();
    const stub = stubDocker(d);
    const tmp = join(d, "tmp");
    mkdirSync(join(tmp, "ghaar-a", "tmp"), { recursive: true });
    mkdirSync(join(tmp, "ghaar-b"), { recursive: true });
    mkdirSync(join(tmp, "ghr-legacy"), { recursive: true });
    mkdirSync(join(tmp, "keep"), { recursive: true });
    const r = await sh(ka, [], { DOCKER: stub.bin, HOST_TMP_DIR: tmp, PS_OUT: "c1\\nc2\\n" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("removed 2 container(s)");
    const calls = stub.calls();
    expect(calls.slice(0, 6).map((c) => c.at(-1))).toEqual(["label=ghaar.parent", "label=ghaar.managed=1", "name=^ghaar-", "label=ghr.parent", "label=ghr.managed=1", "name=^ghr-"]);
    expect(calls[6]).toEqual(["rm", "-f", "c1", "c2"]);
    expect(readdirSync(tmp)).toEqual(["keep"]);
    expect(r.out).toContain("done");
  });

  test("no containers; root-owned leftovers fall back to an alpine wipe; missing tmp root", async () => {
    const d = tempDir();
    const stub = stubDocker(d);
    const tmp = join(d, "tmp");
    const locked = join(tmp, "ghaar-x");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "f"), "");
    chmodSync(locked, 0o500);
    restore.push(locked);
    const r = await sh(ka, [], { DOCKER: stub.bin, HOST_TMP_DIR: tmp, PS_OUT: "" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("no ghaar containers running");
    if (process.getuid?.() !== 0) expect(stub.calls().at(-1)).toEqual(["run", "--rm", "-v", `${tmp}:/wipe`, "alpine:3", "sh", "-c", "rm -rf /wipe/ghaar-* /wipe/ghr-*"]);

    const r2 = await sh(ka, [], { DOCKER: stub.bin, HOST_TMP_DIR: join(d, "absent"), PS_OUT: "" });
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("done");
  });
});
