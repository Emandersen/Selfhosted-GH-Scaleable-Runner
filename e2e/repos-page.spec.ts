import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("repos & orgs: targets come first; manual add and saved credentials start collapsed", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="targets"]').click();
  await expect(page.locator("main h2").first()).toHaveText("targets");
  await expect(page.locator('[data-manual] input[name="name"]')).toBeHidden();
  await expect(page.locator("[data-creds] table")).toBeHidden();
  await page.locator("[data-manual] > summary").click();
  await expect(page.locator('[data-manual] input[name="name"]')).toBeVisible();
  // advanced target fields stay folded inside the manual form
  await expect(page.locator('[data-advanced] input[name="minWarm"]')).toBeHidden();
  await page.locator("[data-advanced] > summary").click();
  await expect(page.locator('[data-advanced] input[name="minWarm"]')).toBeVisible();
});
