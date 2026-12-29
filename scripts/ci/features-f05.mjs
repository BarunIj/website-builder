import assert from "node:assert/strict";
import { expect } from "@playwright/test";
export async function afterUpdate({ page, row, browser }) {
  const started = page.waitForResponse((r) => r.url().endsWith("/start"));
  await row.getByRole("button", { name: "start preview" }).click();
  const { url } = await (await started).json();
  assert.match(url, /^http:\/\/127\.0\.0\.1:5173\//);
  const view = await browser.newPage();
  await view.goto(url);
  await expect(view.getByRole("heading")).toHaveText("Hello");
  await row
    .getByLabel("index.html")
    .fill('<h1>Reloaded</h1><script>window.bad=1</script><img src="/no.png">');
  await row.getByRole("button", { name: "reload preview" }).click();
  await expect(view.getByRole("heading")).toHaveText("Reloaded");
  await expect(view.locator("img")).toHaveCount(0);
  await view.close();
  await row.getByRole("button", { name: "stop preview" }).click();
  await expect(row.getByText(/v5/)).toBeVisible();
}
