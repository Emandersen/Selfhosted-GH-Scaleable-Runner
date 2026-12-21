import { describe, expect, test } from "bun:test";
import { DebugSessions, MAX_DEBUG_MINUTES, spawnPty, Terminals, type SpawnPty, type TermSocket } from "../src/debug.ts";
import { Docker } from "../src/docker.ts";
import { FakeExec } from "./helpers.ts";

function setup() {
  const clock = { now: 1_000_000 };
  const exec = new FakeExec();
  const cleaned: string[] = [];
  const logs: string[] = [];
  const spawned: string[][] = [];
  const spawn: SpawnPty = (cmd, out) => {
    spawned.push(cmd);
    out("ready\n");
    return { write: () => {}, kill: () => {}, done: new Promise(() => {}) };
  };
  const debug = new DebugSessions({ docker: new Docker(exec), dockerBin: "docker", cleanup: async (r) => void cleaned.push(r), log: (l) => logs.push(l), spawn, now: () => clock.now });
  return { clock, exec, cleaned, logs, spawned, debug };
}
const docker = (exec: FakeExec, verb: string) => exec.calls.filter((c) => c[1] === verb);

describe("debug sessions (#20)", () => {
  test("keep commits the failed runner and starts a sleeping copy with its mounts; expiry tears everything down", async () => {
    const c = setup();
    c.exec.on((x) => (x[1] === "commit" ? ((c.clock.now += 90_000), { code: 0 }) : undefined)); // slow commit
    const started = c.clock.now;
    const s = (await c.debug.keep("ghaar-abc", 15, "o/r", "build"))!;
    expect(s.createdAt).toBe(started + 90_000); // expiry counts from when the shell exists
    expect(s.container).toMatch(/^ghaar-dbg-[a-f0-9]{16}$/);
    expect(docker(c.exec, "commit")[0]).toEqual(["docker", "commit", "ghaar-abc", s.image]);
    const run = docker(c.exec, "run")[0]!;
    expect(run).toContain("--volumes-from");
    expect(run.slice(-2)).toEqual([s.image, String(15 * 60)]);
    expect(run).toContain("ghaar.kind=debug");
    expect(s.expiresAt - s.createdAt).toBe(15 * 60_000);
    expect(c.debug.list()).toEqual([s]);
    expect(c.logs.at(-1)).toContain(`kept failed job build (o/r) as ${s.container} for 15 min`);
    // not yet expired
    c.clock.now += 14 * 60_000;
    await c.debug.sweep();
    expect(c.debug.list()).toHaveLength(1);
    c.clock.now += 61_000;
    await c.debug.sweep();
    expect(c.debug.list()).toEqual([]);
    expect(c.exec.calls.some((x) => x[1] === "rm" && x.includes(s.container) && x.includes("ghaar-abc"))).toBe(true);
    expect(docker(c.exec, "rmi")[0]).toEqual(["docker", "rmi", "-f", s.image]);
    expect(c.cleaned).toEqual(["ghaar-abc"]);
  });

  test("minutes are clamped to 1..MAX; release early; unknown or malformed ids are refused", async () => {
    const c = setup();
    const long = (await c.debug.keep("r1", 100_000, "o/r", "b"))!;
    expect(long.expiresAt - long.createdAt).toBe(MAX_DEBUG_MINUTES * 60_000);
    const short = (await c.debug.keep("r2", 0, "o/r", "b"))!;
    expect(short.expiresAt - short.createdAt).toBe(60_000);
    expect(await c.debug.release(short.id)).toBe(true);
    expect(await c.debug.release(short.id)).toBe(false);
    for (const bad of ["../../etc", "ABC", "", "x".repeat(65), `${long.id};rm`]) expect(c.debug.get(bad)).toBeNull();
    expect(c.debug.get(long.id)).toBe(long);
    c.clock.now += 1;
    const third = (await c.debug.keep("r3", 5, "o/r", "b"))!;
    expect(c.debug.list().map((s) => s.id)).toEqual([long.id, third.id]); // oldest first
    await c.debug.releaseAll();
    expect(c.debug.list()).toEqual([]);
  });

  test("docker failures: keep returns null and cleans up; teardown errors are logged, not thrown", async () => {
    const c = setup();
    c.exec.on((x) => (x[1] === "commit" ? { code: 1, stderr: "no space" } : x[1] === "rmi" ? { code: 1, stderr: "No such image" } : undefined));
    expect(await c.debug.keep("r1", 5, "o/r", "b")).toBeNull();
    expect(c.logs.some((l) => l.includes("keeping r1 for debugging failed") && l.includes("no space"))).toBe(true);
    expect(c.cleaned).toEqual(["r1"]); // the runner dir is still removed
    expect(c.logs.some((l) => l.includes("debug cleanup of"))).toBe(true); // rmi of the never-created image failed
  });

  test("attach spawns a shell in the session's own container only", async () => {
    const c = setup();
    const s = (await c.debug.keep("r1", 5, "o/r", "b"))!;
    const out: string[] = [];
    expect(c.debug.attach(s.id, (x) => out.push(x))).not.toBeNull();
    expect(c.spawned[0]!.slice(0, 4)).toEqual(["docker", "exec", "-i", s.container]);
    expect(out).toEqual(["ready\n"]);
    expect(c.debug.attach("deadbeef00000000", () => {})).toBeNull();
  });

  test("spawnPty runs a real process with piped stdin", async () => {
    const out: string[] = [];
    const p = spawnPty(["cat"], (x) => out.push(x));
    p.write("hello\n");
    await new Promise((r) => setTimeout(r, 50));
    p.kill();
    await p.done;
    expect(out.join("")).toBe("hello\n");
  });
});

describe("terminals (#20)", () => {
  function sock(session: string) {
    const sent: string[] = [];
    const closed: [number?, string?][] = [];
    const ws: TermSocket = { data: { kind: "terminal", session, actor: "admin", ip: "10.0.0.5" }, send: (x) => sent.push(x), close: (code, reason) => void closed.push([code, reason]) };
    return { ws, sent, closed };
  }

  test("open / command / close are audited; unknown sessions and oversized frames are refused", async () => {
    let exit: (n: number) => void = () => {};
    const written: string[] = [];
    let killed = false;
    const fakeDebug = {
      attach: (id: string, out: (x: string) => void) =>
        id === "aa11" ? (out("$ "), { write: (x: string) => void written.push(x), kill: () => void (killed = true), done: new Promise<number>((r) => (exit = r)) }) : null,
    };
    const audit: { action: string; status: number; detail: string; ip: string }[] = [];
    const t = new Terminals(fakeDebug as never, (e) => void audit.push(e));
    const a = sock("aa11");
    t.open(a.ws);
    expect(a.sent).toEqual(["$ "]);
    t.message(a.ws, "ls -la");
    t.message(a.ws, "pwd\n");
    expect(written).toEqual(["ls -la\n", "pwd\n"]);
    expect(audit.map((x) => [x.action, x.detail])).toEqual([
      ["debug terminal opened", "aa11"],
      ["debug command", "aa11: ls -la"],
      ["debug command", "aa11: pwd"],
    ]);
    expect(audit[0]!.ip).toBe("10.0.0.5");
    t.message(a.ws, "x".repeat(5000));
    expect(a.closed).toEqual([[1009, "input too large"]]);
    expect(audit.at(-1)).toMatchObject({ action: "debug command refused", status: 413 });
    t.close(a.ws);
    expect(killed).toBe(true);
    expect(audit.at(-1)!.action).toBe("debug terminal closed");
    t.close(a.ws); // second close is a no-op
    t.message(a.ws, "ignored after close");
    expect(written).toHaveLength(2);
    // shell exits → socket closes
    const b = sock("aa11");
    t.open(b.ws);
    exit(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.closed).toEqual([[1000, "shell exited"]]);
    // unknown session
    const u = sock("ffff");
    t.open(u.ws);
    expect(u.closed).toEqual([[4404, "no such debug session"]]);
    expect(audit.at(-1)).toMatchObject({ action: "debug terminal", status: 404 });
    t.close(u.ws);
  });
});
