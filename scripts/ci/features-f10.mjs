import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
export function setup(env) {
  Object.assign(env, {
    R38_PROVIDERS: "google,alibaba",
    R38_ENDPOINT: "https://r38.invalid/chat/completions",
    R38_TOKEN: randomBytes(24).toString("hex"),
  });
}
export async function afterDelete({ page, refresh }) {
  await page
    .locator("textarea")
    .first()
    .fill(JSON.stringify({ prompt: "user@example.org", dlpMode: "block" }));
  const denied = page.waitForResponse((r) => r.url().endsWith("/stream"));
  await page.getByRole("button", { name: "Stream completion" }).click();
  assert.equal((await denied).status(), 403);
  await expect(page.getByRole("alert")).toContainText("Blocked by DLP");
  await refresh.click();
  await expect(page.getByRole("article").first()).toContainText("dlp_blocked");
}
