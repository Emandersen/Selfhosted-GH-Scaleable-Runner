import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const PORT = 18765;
// NixOS can't run Playwright's downloaded browsers; use the system Chrome when there is one.
const systemChrome = ["/run/current-system/sw/bin/google-chrome", "/usr/bin/google-chrome"].find((p) => existsSync(p));
const executablePath = process.env.PLAYWRIGHT_CHROME ?? systemChrome;

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    ...devices["Desktop Chrome"],
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: {
    command: `bun e2e/server.ts`,
    url: `http://127.0.0.1:${PORT}/healthz`,
    env: { E2E_PORT: String(PORT) },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
