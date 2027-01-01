import { expect } from "@playwright/test";
export async function afterDelete({ page, refresh }) {
  const editor = page.locator("textarea").first();
  const input = JSON.parse(await editor.inputValue());
  for (const targetModel of ["gemini-2.5-flash", "qwen3-coder-32b"]) {
    await editor.fill(
      JSON.stringify({
        ...input,
        targetModel,
        prompt: "Private user@example.org",
      }),
    );
    const denied = page.waitForResponse((r) => r.url().endsWith("/generate"));
    await page.getByRole("button", { name: "Generate diff" }).click();
    expect((await denied).status()).toBe(403);
    await expect(page.getByRole("alert")).toBeVisible();
  }
  await refresh.click();
  await expect(page.getByRole("article")).toHaveCount(0);
}
