import { describe, expect, test } from "bun:test";
import { Docker, DockerError } from "../src/docker.ts";
import { realExec } from "../src/exec.ts";
import { FakeExec } from "./helpers.ts";

describe("realExec", () => {
  test("run captures output and exit code", async () => {
    expect(await realExec.run(["sh", "-c", "echo out; echo err >&2; exit 3"])).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
  });
  test("stream yields lines from stdout and stderr, incl. trailing partial", async () => {
    const lines: string[] = [];
    const h = realExec.stream(["sh", "-c", "printf 'a\\nb\\r\\n'; printf 'e\\n' >&2; printf tail"], (l) => lines.push(l));
    expect(await h.done).toBe(0);
    expect(lines.sort()).toEqual(["a", "b", "e", "tail"]);
  });
  test("stream kill", async () => {
    const h = realExec.stream(["sleep", "10"], () => {});
    h.kill();
    expect(await h.done).not.toBe(0);
  });
});

describe("Docker", () => {
  test("run returns id; failure throws", async () => {
    const ex = new FakeExec().on((c) => (c[1] === "run" && c[2] === "bad" ? { code: 125, stderr: "nope\n" } : c[1] === "run" ? { stdout: "abc\n" } : undefined));
    const d = new Docker(ex, "dk");
    expect(await d.run(["-d", "img"])).toBe("abc");
    expect(ex.calls[0]).toEqual(["dk", "run", "-d", "img"]);
    await expect(d.run(["bad"])).rejects.toBeInstanceOf(DockerError);
    await expect(d.run(["bad"])).rejects.toThrow("docker run failed (125): nope");
  });
  test("rm, ps, reapSiblings", async () => {
    const ex = new FakeExec().on((c) => (c[1] === "ps" && c.includes("label=ghr.parent=ghr-1") ? { stdout: "s1\ns2\n" } : c[1] === "ps" ? { stdout: "" } : undefined));
    const d = new Docker(ex);
    await d.rm([]);
    expect(ex.calls).toHaveLength(0);
    expect(await d.ps(["name=x"])).toEqual([]);
    expect(await d.reapSiblings("ghr-1")).toEqual(["s1", "s2"]);
    expect(ex.calls.at(-1)).toEqual(["docker", "rm", "-f", "s1", "s2"]);
    expect(ex.calls[0]).toEqual(["docker", "ps", "-a", "--format", "{{.Names}}", "--filter", "name=x"]);
  });
  test("wait parses exit code, -1 on error", async () => {
    const ex = new FakeExec().on((c) => (c[2] === "gone" ? { code: 1, stdout: "" } : c[2] === "ok" ? { stdout: "42\n" } : undefined));
    const d = new Docker(ex);
    expect(await d.wait("ok")).toBe(42);
    expect(await d.wait("gone")).toBe(-1);
  });
  test("logs, commit, rmi", async () => {
    const ex = new FakeExec();
    const d = new Docker(ex);
    const got: string[] = [];
    const h = d.logs("ghr-1", (l) => got.push(l));
    ex.log("ghr-1", "hello");
    h.kill();
    expect(got).toEqual(["hello"]);
    expect(ex.killed).toEqual(["ghr-1"]);
    await d.commit("ghr-1", "ghr-cache/u:latest");
    await d.rmi("ghr-cache/u:latest");
    expect(ex.calls.slice(1)).toEqual([
      ["docker", "commit", "ghr-1", "ghr-cache/u:latest"],
      ["docker", "rmi", "-f", "ghr-cache/u:latest"],
    ]);
  });
  test("imageCreated", async () => {
    const ex = new FakeExec().on((c) =>
      c.at(-1) === "missing" ? { code: 1 } : c.at(-1) === "junk" ? { stdout: "not a date" } : c[1] === "image" ? { stdout: "2024-01-02T03:04:05.000Z\n" } : undefined,
    );
    const d = new Docker(ex);
    expect(await d.imageCreated("ok")).toBe(Date.parse("2024-01-02T03:04:05.000Z"));
    expect(await d.imageCreated("missing")).toBeNull();
    expect(await d.imageCreated("junk")).toBeNull();
  });
  test("listImages", async () => {
    let out = JSON.stringify({ Repository: "ghr-cache/u", Tag: "latest", Size: "1.2GB", CreatedAt: "2024-01-02 03:04:05 +0000 UTC" });
    const ex = new FakeExec().on((c) => (c[1] === "image" ? { stdout: out } : undefined));
    const d = new Docker(ex);
    expect(await d.listImages("ghr-cache/*")).toEqual([{ ref: "ghr-cache/u:latest", size: "1.2GB", createdAt: Date.parse("2024-01-02T03:04:05Z") }]);
    out = "";
    expect(await d.listImages("ghr-cache/*")).toEqual([]);
  });
});
