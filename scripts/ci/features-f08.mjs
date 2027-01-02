import { expect } from "@playwright/test";
export async function afterUpdate({ row, page }) {
  await row.getByRole("button", { name: "Install component" }).click();
  await expect(row.getByText(/v3/)).toBeVisible();
  await row.getByRole("button", { name: "Render in isolation" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Provider is unavailable",
  );
  await row.getByRole("button", { name: "Uninstall component" }).click();
  await expect(row.getByText(/v4/)).toBeVisible();
}
