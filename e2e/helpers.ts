import { expect, type Page } from "@playwright/test";

export async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator('input[name="password"]').fill("e2e-password-123");
  await page.locator('input[name="password"]').press("Enter");
  await expect(page.locator('[data-tab="dashboard"]')).toBeVisible();
}
