import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("send test alert shows per-channel result", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="settings"]').click();
  await page.locator('[data-action="test-alert"][data-channel="slack"]').click();
  await expect(page.locator("[data-flash]")).toHaveText("Test alert · slack: not configured");
  // the SLO setting is validated
  await page.locator('input[name="queueWaitSlo"]').fill("p95 under a minute");
  await page.locator('[data-form="settings"] button.pri').click();
  await expect(page.locator("[data-flash]")).toContainText("queueWaitSlo must look like");
});
