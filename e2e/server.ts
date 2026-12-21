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
await startAgent(["--join", `http://127.0.0.1:${PORT}`, "--token", joinToken], { env: dirs(), exec: new FakeExec(), fetch: new FakeFetch().fn, stdout: () => {} });
// Debug mode (#20): a kept failed container whose "shell" is a local sh (docker is faked).
(app.debug as unknown as { spawn: typeof spawnPty }).spawn = (_cmd, out) => spawnPty(["sh"], out);
await app.debug.keep("ghaar-e2e-failed", 30, "o/r", "build");
console.log(`e2e fixture on :${PORT}`);
