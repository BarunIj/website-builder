import { expect } from "@playwright/test";
async function query(page) {
  await page.getByLabel("Search authorized documents").fill("deployment");
  await page.getByRole("button", { name: "Search documents" }).click();
}
export async function beforeUpdate({ page }) {
  await query(page);
  await expect(page.getByLabel("Last result")).toContainText(
    "CloudEdge Deployments",
  );
}
export async function afterDelete({ page }) {
  await query(page);
  await expect(page.getByLabel("Last result")).toContainText(
    '"totalIndexed": 0',
  );
}
