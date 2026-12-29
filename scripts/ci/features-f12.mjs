import { randomBytes } from "node:crypto";
import { expect } from "@playwright/test";
export function setup(env) {
  Object.assign(env, { MCP_SIGNING_SECRET: randomBytes(32).toString("hex") });
}
export async function afterDelete({ page, code }) {
  const create = page.getByRole("button", { name: "Create " + code });
  await page.getByRole("button", { name: "List tools" }).click();
  await expect(page.getByLabel("Last result")).toContainText("list_notes");
  await create.click();
  const item = page.getByRole("article").first();
  await item.getByRole("button", { name: "reject" }).click();
  await expect(item).toContainText("rejected");
  await create.click();
  const next = page
    .getByRole("article")
    .filter({ hasText: "pending_approval" });
  await next.getByRole("button", { name: "approve" }).click();
  await expect(
    page.getByRole("article").filter({ hasText: "executed" }),
  ).toHaveCount(1);
  await create.click();
  const pending = page
    .getByRole("article")
    .filter({ hasText: "pending_approval" });
  await pending.getByRole("button", { name: "Delete" }).click();
  await expect(pending).toHaveCount(0);
}
