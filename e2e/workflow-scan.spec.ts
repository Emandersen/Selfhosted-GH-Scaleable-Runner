import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("target row shows workflow risk; findings open with file:line and a fix (#63)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="targets"]').click();
  const row = page.locator("tr", { hasText: "o/risky" });
  await expect(row.locator("[data-scan]")).toContainText("1 high");
  await row.locator('[data-action="scan-open"]').click();
  const f = page.locator("[data-scan-findings]");
  await expect(f).toContainText("o/risky .github/workflows/pr.yml:12");
  await expect(f).toContainText("fix: pass it through env");
  await f.locator('[data-action="scan-close"]').click();
  await expect(page.locator("[data-scan-findings]")).toHaveCount(0);
});
