import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

for (const tab of ["dashboard", "nodes", "jobs", "settings"]) {
  test(`${tab} at 375px has no horizontal scroll and actions are tappable (#50)`, async ({ page }) => {
    await login(page);
    await page.locator(`[data-tab="${tab}"]`).tap();
    await expect(page.locator(`[data-tab="${tab}"].on`)).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    // every button outside a horizontally scrolling table is at least 32px tall
    const small = await page.evaluate(() =>
      [...document.querySelectorAll("button, a.btn")].filter((b) => !b.closest(".scroll") && b.getBoundingClientRect().height > 0 && b.getBoundingClientRect().height < 32).map((b) => b.textContent),
    );
    expect(small).toEqual([]);
  });
}

test("drain and resume from a phone (#50)", async ({ page }) => {
  await login(page);
  await page.locator('[data-action="drain"]').tap();
  await expect(page.locator("[data-flash]")).toContainText("Draining");
  await page.locator('[data-action="resume"]').tap();
  await expect(page.locator("[data-flash]")).toContainText("Resumed");
});
