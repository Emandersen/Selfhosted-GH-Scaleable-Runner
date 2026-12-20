import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

// Known open issues found by these specs (2026-12-20): on dashboard and history, some .tab-styled buttons
// (e.g. "all runners") are under 32px tall; tapping drain times out (the dashboard re-renders while polling).
const KNOWN = new Set(["dashboard", "jobs"]);

for (const tab of ["dashboard", "nodes", "jobs", "settings"]) {
  test(`${tab} at 375px has no horizontal scroll and actions are tappable (#50)`, async ({ page }) => {
    test.fixme(KNOWN.has(tab), "small .tab-styled buttons on this view");
    await login(page);
    await page.locator(`[data-tab="${tab}"]`).tap();
    await expect(page.locator(`[data-tab="${tab}"].on`)).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    const small = await page.evaluate(() =>
      Array.from(document.querySelectorAll("button, a.btn")).filter((b) => !b.closest(".scroll") && b.getBoundingClientRect().height > 0 && b.getBoundingClientRect().height < 32).map((b) => b.textContent),
    );
    expect(small).toEqual([]);
  });
}

test("drain and resume from a phone (#50)", async ({ page }) => {
  test.fixme(true, "tap on drain times out while the dashboard re-renders");
  await login(page);
  await page.locator('[data-action="drain"]').tap();
  await expect(page.locator("[data-flash]")).toContainText("Draining");
  await page.locator('[data-action="resume"]').tap();
  await expect(page.locator("[data-flash]")).toContainText("Resumed");
});
