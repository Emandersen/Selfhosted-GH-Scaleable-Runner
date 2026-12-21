import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("a node runs on demand by default; warm standby is opt-in and persists (#17)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="nodes"]').click();
  const cell = page.locator('[data-node-standby="e2e-node"]');
  await expect(cell).toContainText("on demand");
  await expect(page.locator('[data-cold-start="e2e-node"]')).toBeVisible();
  await page.locator("tr", { hasText: "e2e-node" }).locator('[data-action="node-edit"]').click();
  await page.locator('[data-form="node"] input[name="standby"]').fill("universal=1");
  await page.locator('[data-form="node"] button.pri').click();
  await expect(cell).toContainText("universal 1");
  await page.reload();
  await page.locator('[data-tab="nodes"]').click();
  await expect(page.locator('[data-node-standby="e2e-node"]')).toContainText("universal 1");
});
