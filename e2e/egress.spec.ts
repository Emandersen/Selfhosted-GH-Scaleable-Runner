import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("a profile can switch on egress audit, persisted (#61)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="profiles"]').click();
  const form = page.locator('[data-form="profile"]');
  await form.locator('input[name="name"]').fill("audited");
  await form.locator("[data-profile-advanced] > summary").click(); // advanced fields are folded (#81)
  await form.locator('input[name="egressAudit"]').check();
  await form.locator("button.pri").click();
  await page.locator("tr", { hasText: "audited" }).locator('[data-action="profile-edit"]').click();
  await expect(page.locator('[data-form="profile"] input[name="egressAudit"]')).toBeChecked();
});
