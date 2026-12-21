import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("dashboard shows free disk space (#60)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="dashboard"]').click();
  await expect(page.locator("[data-disk]")).toContainText(/disk \d+(\.\d)?% free/);
  await expect(page.locator("[data-disk-paused]")).toHaveCount(0);
});
