import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("setting a price zone shows the power panel; without prices nothing is held (#57)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="settings"]').click();
  await page.locator('input[name="priceZone"]').fill("MARS");
  await page.locator('[data-form="settings"] button.pri').click();
  await expect(page.locator("[data-flash]")).toContainText("priceZone must be one of");
  await page.locator('input[name="priceZone"]').fill("DK1");
  await page.locator('[data-form="settings"] button.pri').click();
  await expect(page.locator("[data-flash]")).toHaveText("Settings saved.");
  await page.locator('[data-tab="dashboard"]').click();
  await expect(page.locator("[data-energy]")).toContainText("POWER DK1");
  await expect(page.locator("[data-energy]")).toContainText("nothing is held");
});
