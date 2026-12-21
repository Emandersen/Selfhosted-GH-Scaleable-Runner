import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("open terminal on kept container and run a command", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="dashboard"]').click();
  const debug = page.locator("[data-debug]");
  await expect(debug).toContainText("ghaar-dbg-");
  await expect(debug).toContainText("build");
  await debug.locator('[data-action="debug-term"]').click();
  const input = page.locator('[data-form="term"] input[name="line"]');
  await input.fill("echo hello-from-$((40+2))");
  await input.press("Enter");
  await expect(page.locator("[data-term-out]")).toContainText("hello-from-42");
  await expect(input).toHaveValue("");
  await page.locator('[data-action="debug-term-close"]').click();
  await expect(page.locator("[data-term-out]")).toHaveCount(0);
});
