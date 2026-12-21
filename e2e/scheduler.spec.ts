import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("profiles can require node labels; nodes show capacity bars (#16)", async ({ page }) => {
  await login(page);
  // nodes tab: every node and the controller get a capacity meter
  await page.locator('[data-tab="nodes"]').click();
  await expect(page.locator('[data-node-capacity="e2e-node"] .meter.mini')).toBeVisible();
  await expect(page.locator('[data-node-capacity="e2e-node"]')).toContainText("/");
  // a profile that only runs on gpu nodes; the requirement persists across a reload
  await page.locator('[data-tab="profiles"]').click();
  const form = page.locator('[data-form="profile"]');
  await form.locator('input[name="name"]').fill("cuda");
  await form.locator('input[name="nodeLabels"]').fill("gpu");
  await form.locator("button.pri").click();
  const row = page.locator("tr", { hasText: "cuda" });
  await expect(row).toContainText("on gpu");
  await page.reload();
  await page.locator('[data-tab="profiles"]').click();
  await expect(page.locator("tr", { hasText: "cuda" })).toContainText("on gpu");
  // invalid labels are refused by the server
  await form.locator('input[name="name"]').fill("bad");
  await form.locator('input[name="nodeLabels"]').fill("--privileged");
  await form.locator("button.pri").click();
  await expect(page.locator("tr", { hasText: "bad" })).toHaveCount(0);
});
