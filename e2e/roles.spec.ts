import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("the header shows who is signed in and their role (#24)", async ({ page }) => {
  await login(page);
  await expect(page.locator("[data-user]")).toHaveText("admin · admin");
});
