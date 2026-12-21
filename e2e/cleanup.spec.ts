import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("history tags a job whose cleanup check found leftovers (#62)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="jobs"]').click();
  const row = page.locator("tr", { hasText: "leaky" });
  await expect(row.locator("[data-cleanup]")).toHaveAttribute("title", "left behind: 1 networks (removed)");
});
