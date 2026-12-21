import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("cache tab shows the LAN actions/cache server state (#21)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="cache"]').click();
  await expect(page.locator("[data-actions-cache]")).toContainText("using GitHub's cache");
});
