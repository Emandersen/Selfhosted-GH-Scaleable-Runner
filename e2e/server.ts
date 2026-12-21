/**
 * Fixture for Playwright: the real GHAAR app (UI, API, WebSocket) with docker and GitHub faked, plus one remote
 * agent that has joined it. Run by playwright.config.ts as its webServer.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAgent, startApp } from "../src/main.ts";
import { FakeExec, FakeFetch, seedRunnerDist } from "../tests/helpers.ts";
import { loadConfig } from "../src/config.ts";
import { spawnPty } from "../src/debug.ts";

const PORT = Number(process.env.E2E_PORT ?? 18765);

function dirs() {
  const data = mkdtempSync(join(tmpdir(), "ghaar-e2e-"));
  const tmp = mkdtempSync(join(tmpdir(), "ghaar-e2e-tmp-"));
  const env = { DATA_DIR: data, HOST_DATA_DIR: data, HOST_TMP_DIR: tmp };
  seedRunnerDist(loadConfig(env));
  return env;
}

const app = await startApp({
  env: { ...dirs(), PORT: String(PORT), ADMIN_PASSWORD: "e2e-password-123", MIN_STANDBY_RUNNERS: "1" },
  exec: new FakeExec(),
  fetch: new FakeFetch().fn,
  stdout: () => {},
});
const { joinToken } = app.store.createNode({ name: "e2e-node", labels: ["gpu"], maxRunners: 3 });
const agentExec = new FakeExec().on((x) => (x[0] === "nvidia-smi" ? { stdout: "E2E GPU, 1024\n" } : undefined));
await startAgent(["--join", `http://127.0.0.1:${PORT}`, "--token", joinToken], { env: dirs(), exec: agentExec, fetch: new FakeFetch().fn, stdout: () => {} });
// Debug mode (#20): a kept failed container whose "shell" is a local sh (docker is faked).
(app.debug as unknown as { spawn: typeof spawnPty }).spawn = (_cmd, out) => spawnPty(["sh"], out);
await app.debug.keep("ghaar-e2e-failed", 30, "o/r", "build");
// A target with workflow risk findings (#63).
const scanTarget = app.store.createTarget({ kind: "repo", name: "o/risky", profileId: app.store.universalProfile().id, credentialId: app.store.createCredential("e2e", "ghp_e2e").id, maxConcurrency: 1, minWarm: 0, enabled: false });
app.store.saveScan(scanTarget.id, { at: Date.now(), repos: 1, error: null, findings: [{ repo: "o/risky", file: ".github/workflows/pr.yml", line: 12, rule: "script-injection", severity: "high", message: "github.event.issue.title in run:", fix: "pass it through env" }] });
// A finished job whose cleanup check found leftovers (#62).
app.store.addJob({ target: "o/r", jobName: "leaky", profile: "universal", runner: "ghaar-e2e-leaky", startedAt: Date.now() - 60_000, finishedAt: Date.now(), durationSec: 60, status: "succeeded", exitCode: 0, log: "", cleanup: { ok: false, leftover: { containers: 0, networks: 1, volumes: 0, dirs: 0 }, errors: [] } });
console.log(`e2e fixture on :${PORT}`);
