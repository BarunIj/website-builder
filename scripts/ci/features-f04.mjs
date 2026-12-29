import { expect } from "@playwright/test";
export function setup(env) {
  Object.assign(env, {
    WIRING_DATABASE_URL: process.env.WIRING_TEST_URL,
    WIRING_GRANT_UNTIL: String(Date.now() + 120000),
  });
}
export async function afterUpdate({ row }) {
  await row.getByRole("button", { name: "Review table access" }).click();
  await expect(row.page().getByText(/"engine": "local"/)).toBeVisible();
  await row.getByRole("button", { name: "Provision database" }).click();
  await expect(row).toContainText("wired", { timeout: 12000 });
}
