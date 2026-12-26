import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("profiles take size caps for label-sized jobs, persisted (#53)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="profiles"]').click();
  const form = page.locator('[data-form="profile"]');
  await form.locator('input[name="name"]').fill("sized");
  await form.locator("[data-profile-advanced] > summary").click(); // advanced fields are folded (#81)
  await form.locator('input[name="maxCpu"]').fill("4");
  await form.locator('input[name="maxMemoryGb"]').fill("8");
  await form.locator("button.pri").click();
  await page.locator("tr", { hasText: "sized" }).locator('[data-action="profile-edit"]').click();
  await expect(page.locator('[data-form="profile"] input[name="maxCpu"]')).toHaveValue("4");
  await expect(page.locator('[data-form="profile"] input[name="maxMemoryGb"]')).toHaveValue("8");
});
