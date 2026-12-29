import { expect } from "@playwright/test";
export async function afterUpdate({ row }) {
  await expect(row.getByText("Live updates connected")).toBeVisible();
  await row.getByRole("button", { name: /Select h1/ }).click();
  await row.getByLabel("Component title").fill("Edited");
  await row.getByRole("button", { name: "Apply edit" }).click();
  await expect(row.getByRole("button", { name: /Select h1/ })).toContainText(
    "Edited",
  );
  await row.getByRole("button", { name: "Undo edit" }).click();
  await expect(row.getByRole("button", { name: /Select h1/ })).toContainText(
    "Home",
  );
}
