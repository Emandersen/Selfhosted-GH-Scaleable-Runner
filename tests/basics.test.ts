import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sendAlert } from "../src/alerts.ts";
import { loadConfig } from "../src/config.ts";
import { decrypt, deriveKey, encrypt, hmacSha256Hex, loadOrCreateSecret, randomId, verifyGitHubSignature } from "../src/crypto.ts";
import { LogBus } from "../src/logs.ts";
import { classifyLine, escapeHtml, formatBytes, formatDuration, hideBanner, shellSplit } from "../src/shared.ts";
import { FakeFetch, jsonRes, tempDir } from "./helpers.ts";

describe("config", () => {
  test("defaults", () => {
    const c = loadConfig({});
    expect(c).toMatchObject({
      port: 8080, dataDir: "/data", hostDataDir: "/data", hostTmpDir: "/tmp/ghaar", globalMaxRunners: 4,
      minStandbyRunners: 1, pollInterval: 3, cacheTtlDays: 7, maxJobMinutes: 60, dockerBin: "docker",
      defaultImage: "catthehacker/ubuntu:full-latest", wipeImage: "alpine:3", secretKey: undefined, adminPassword: undefined,
    });
    expect(c.hooksSourceDir.endsWith("/hooks")).toBe(true);
  });
  test("overrides and invalid ints", () => {
    const c = loadConfig({ PORT: "9000", GLOBAL_MAX_RUNNERS: "0", POLL_INTERVAL: "x", MIN_STANDBY_RUNNERS: "2", SECRET_KEY: "s", ADMIN_PASSWORD: "p", HOST_DATA_DIR: "/h", HOOKS_DIR: "/hk", DOCKER_BIN: "podman", DEFAULT_IMAGE: "img", WIPE_IMAGE: "busybox", CACHE_TTL_DAYS: "0", MAX_JOB_MINUTES: "5", HOST_TMP_DIR: "/t", DATA_DIR: "/d" });
    expect(c).toMatchObject({ port: 9000, globalMaxRunners: 4, pollInterval: 3, minStandbyRunners: 2, secretKey: "s", adminPassword: "p", hostDataDir: "/h", hooksSourceDir: "/hk", dockerBin: "podman", defaultImage: "img", wipeImage: "busybox", cacheTtlDays: 0, maxJobMinutes: 5, hostTmpDir: "/t", dataDir: "/d" });
  });
});

describe("crypto", () => {
  const key = deriveKey("secret");
  test("round trip, random iv", () => {
    const a = encrypt(key, "ghp_token");
    expect(a).not.toContain("ghp_token");
    expect(a).not.toBe(encrypt(key, "ghp_token"));
    expect(decrypt(key, a)).toBe("ghp_token");
  });
  test("wrong key and malformed fail", () => {
    expect(() => decrypt(deriveKey("other"), encrypt(key, "x"))).toThrow();
    expect(() => decrypt(key, "abc")).toThrow("malformed");
  });
  test("secret: env wins, file created 0600 and reused", () => {
    const dir = join(tempDir(), "nested");
    expect(loadOrCreateSecret(dir, "env")).toBe("env");
    expect(existsSync(join(dir, ".secret"))).toBe(false);
    const s = loadOrCreateSecret(dir, undefined);
    expect(s).toHaveLength(64);
    expect(statSync(join(dir, ".secret")).mode & 0o777).toBe(0o600);
    expect(loadOrCreateSecret(dir, undefined)).toBe(s);
    expect(readFileSync(join(dir, ".secret"), "utf8")).toBe(s);
  });
  test("signature verification", () => {
    const sig = `sha256=${hmacSha256Hex("k", "body")}`;
    expect(verifyGitHubSignature("k", "body", sig)).toBe(true);
    expect(verifyGitHubSignature("k", "body2", sig)).toBe(false);
    expect(verifyGitHubSignature("k", "body", "sha256=00")).toBe(false);
    expect(verifyGitHubSignature("k", "body", null)).toBe(false);
    expect(verifyGitHubSignature("", "body", sig)).toBe(false);
    expect(verifyGitHubSignature("k", "body", "sha1=x")).toBe(false);
  });
  test("randomId", () => {
    expect(randomId()).toMatch(/^[0-9a-f]{8}$/);
    expect(randomId(2)).toHaveLength(4);
  });
});

describe("shared", () => {
  test("classifyLine", () => {
    expect(classifyLine("2024 Running job: build")).toBe("job");
    expect(classifyLine("[ghaar] ▶ job x")).toBe("job");
    expect(classifyLine("Job build completed with result: Succeeded")).toBe("ok");
    expect(classifyLine("[ghaar] ✔ succeeded")).toBe("ok");
    expect(classifyLine("Job x completed with result: Failed")).toBe("fail");
    expect(classifyLine("✖ timeout")).toBe("fail");
    expect(classifyLine("Error: boom")).toBe("error");
    expect(classifyLine("hello")).toBe("plain");
  });
  test("hideBanner", () => {
    const lines = [
      { runner: "a", line: "banner" },
      { runner: "a", line: "[ghaar] standby" },
      { runner: "a", line: "√ Connected" },
      { runner: "a", line: "Listening for Jobs" },
      { runner: "a", line: "Running job: x" },
      { runner: "b", line: "banner b" },
    ];
    expect(hideBanner(lines).map((l) => l.line)).toEqual(["[ghaar] standby", "Running job: x"]);
  });
  test("formatDuration / formatBytes", () => {
    expect(formatDuration(5)).toBe("5s");
    expect(formatDuration(125)).toBe("2m 5s");
    expect(formatDuration(3725)).toBe("1h 2m");
    expect(formatBytes(500)).toBe("500 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 ** 5 * 2)).toBe("2048.0 TB");
  });
  test("shellSplit", () => {
    expect(shellSplit("")).toEqual([]);
    expect(shellSplit(`--memory 8g  -v "/a b:/c" -e 'X=1 2' a\\ b "q\\"x" ""`)).toEqual(["--memory", "8g", "-v", "/a b:/c", "-e", "X=1 2", "a b", 'q"x', ""]);
    expect(shellSplit(`'it\\s'`)).toEqual(["it\\s"]);
    expect(() => shellSplit(`"open`)).toThrow("unterminated");
  });
  test("escapeHtml", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});

describe("LogBus", () => {
  test("publish, ring buffer, filter, subscribe", () => {
    const bus = new LogBus(2, () => 42);
    const got: string[] = [];
    const unsub = bus.subscribe((l) => got.push(l.line));
    bus.publish("a", "1");
    bus.publish("b", "2");
    const e = bus.publish("a", "3");
    expect(e).toEqual({ seq: 3, ts: 42, runner: "a", line: "3" });
    expect(bus.recent().map((l) => l.line)).toEqual(["2", "3"]);
    expect(bus.recent("a").map((l) => l.line)).toEqual(["3"]);
    unsub();
    bus.publish("a", "4");
    expect(got).toEqual(["1", "2", "3"]);
    expect(new LogBus().publish("x", "y").ts).toBeGreaterThan(0);
  });
});

describe("alerts", () => {
  test("sends discord + ntfy", async () => {
    const f = new FakeFetch().on("POST", /discord/, () => jsonRes({})).on("POST", /ntfy/, () => jsonRes({}));
    expect(await sendAlert({ discordWebhook: "https://discord/x", ntfyUrl: "https://ntfy/t" }, f.fn, { title: "T", message: "M" })).toEqual([]);
    expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({ content: "**T**\nM" });
    expect(f.calls[1]!.init.body).toBe("M");
    expect((f.calls[1]!.init.headers as Record<string, string>).Title).toBe("T");
  });
  test("collects errors; no destinations is a no-op", async () => {
    const f = new FakeFetch().on("POST", /discord/, () => jsonRes({}, 500)).on("POST", /ntfy/, () => {
      throw new Error("down");
    });
    expect(await sendAlert({ discordWebhook: "https://discord/x", ntfyUrl: "https://ntfy/t" }, f.fn, { title: "T", message: "M" })).toEqual([
      "discord: HTTP 500",
      "ntfy: down",
    ]);
    expect(await sendAlert({ discordWebhook: "", ntfyUrl: "" }, f.fn, { title: "T", message: "M" })).toEqual([]);
  });
});

describe("key derivation is stable across releases", () => {
  test("deriveKey output is pinned (changing it makes every stored PAT and app key undecryptable)", () => {
    expect(deriveKey("test").toString("hex")).toBe(createHash("sha256").update("ghr-pat-key:test").digest("hex"));
    expect(deriveKey("test").toString("hex")).toBe("9390674a9aebe8af27aae111e58f8116298388ccee04a35dc22d9d37eff140bc");
  });
});
