import { expect, test } from "@playwright/test";
import { login } from "./helpers.ts";

test("a joined node shows online with its inventory; adding one shows the join command (#15)", async ({ page }) => {
  await login(page);
  await page.locator('[data-tab="nodes"]').click();
  const row = page.locator("tr", { hasText: "e2e-node" });
  await expect(row).toContainText("online");
  await expect(row).toContainText("CPU");
  await expect(row).toContainText("gpu");
  // GPU column renders (#72): detected GPUs in the machine column, automatic gpu labels
  await expect(row.locator("[data-gpus]")).toHaveText("GPU: E2E GPU 1.0 GB");
  await expect(row).toContainText("gpu-nvidia");
  await page.locator('[data-form="node"] input[name="name"]').fill("second-box");
  await page.locator('[data-form="node"] button.pri').click();
  await expect(page.locator("[data-join]")).toContainText("ghaar agent --join http://127.0.0.1:18765 --token ghaarjoin_");
  await expect(page.locator("tr", { hasText: "second-box" })).toContainText("waiting to join");
  // the dashboard counts the node's slots
  await page.locator('[data-tab="dashboard"]').click();
  await expect(page.locator("[data-capacity]")).toContainText("/ 7");
});
