import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("saved credentials show their GitHub API quota (#68)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="targets"]').click();
  await page.locator("[data-creds] > summary").click(); // collapsed by default
  await expect(page.locator("th", { hasText: "github api quota" })).toBeVisible();
  await expect(page.locator("[data-quota]").first()).toContainText("not used yet");
});
