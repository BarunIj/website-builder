import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const dir = mkdtempSync(join(tmpdir(), "wb-ci-"));
const entry = "dist/control-plane/server.cjs";
const env = {
  ...process.env,
  PORT: "0",
  WEBSITE_BUILDER_CI_DB: join(dir, "snapshot.sqlite"),
  WEBSITE_BUILDER_AUTH_SECRET: randomBytes(32).toString("hex"),
};
const issue = (tenant) =>
  execFileSync(
    process.execPath,
    [entry, "issue-key", tenant, "automation", "owner"],
    { env, encoding: "utf8" },
  ).trim();
const reportDir = process.env.FEATURE_REPORT_DIR || "coverage/features";
mkdirSync(reportDir, { recursive: true });
let server, browser;
try {
  const key = issue("one");
  const peer = issue("two");
  server = spawn(process.execPath, [entry], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const reader = createInterface({ input: server.stdout });
  const [url] = await once(reader, "line", {
    signal: AbortSignal.timeout(10000),
  });
  reader.close();
  const origin = new URL(url).origin;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  browser = await chromium.launch({
    executablePath: process.env.FEATURE_CHROMIUM || undefined,
  });
  const page = await browser.newPage();
  const failures = [];
  page.on("pageerror", (err) => failures.push(err.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await page.goto(url);
  const tabs = page.getByRole("tab");
  const count = await tabs.count();
  assert(count > 0);
  for (let i = 0; i < count; i++) {
    const tab = tabs.nth(i);
    await tab.click();
    const code = (await tab.innerText()).split(":")[0];
    const password = page.getByLabel("API key", { exact: true });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await password.fill("bad-key");
    await refresh.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await password.fill(key);
    const request = page.waitForResponse(
      (r) => r.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Create " + code, exact: true })
      .click();
    const response = await request;
    assert.equal(response.status(), 201, await response.text());
    const endpoint = new URL(response.url()).pathname;
    const { record } = await response.json();
    const row = page.getByRole("article").filter({ hasText: record.id });
    await expect(row).toBeVisible();
    const read = await fetch(origin + endpoint + "/" + record.id, {
      headers: { "x-api-key": peer },
      redirect: "error",
    });
    assert.equal(read.status, 403);
    await read.text();
    await page.reload();
    await tabs.nth(i).click();
    await password.fill(key);
    await refresh.click();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Update" }).click();
    await expect(row.getByText(/v2/)).toBeVisible();
    if (code === "R36-F05") {
      const started = page.waitForResponse((r) => r.url().endsWith("/start"));
      await row.getByRole("button", { name: "start preview" }).click();
      const { url } = await (await started).json();
      assert.match(url, /^http:\/\/127\.0\.0\.1:5173\//);
      const view = await browser.newPage();
      await view.goto(url);
      await expect(view.getByRole("heading")).toHaveText("Hello");
      await row
        .getByLabel("index.html")
        .fill(
          '<h1>Reloaded</h1><script>window.bad=1</script><img src="/no.png">',
        );
      await row.getByRole("button", { name: "reload preview" }).click();
      await expect(view.getByRole("heading")).toHaveText("Reloaded");
      await expect(view.locator("img")).toHaveCount(0);
      await view.close();
      await row.getByRole("button", { name: "stop preview" }).click();
      await expect(row.getByText(/v5/)).toBeVisible();
    }
    await row.getByRole("button", { name: /Delete|Revoke/ }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText("No records loaded.")).toBeVisible();
    execFileSync(
      process.env.K6_BIN || "k6",
      [
        "run",
        "--quiet",
        "--summary-export",
        join(reportDir, code + ".json"),
        "scripts/ci/features-load.js",
      ],
      {
        env: {
          ...process.env,
          FEATURE_ORIGIN: origin,
          FEATURE_PATH: endpoint,
          FEATURE_KEY: key,
          K6_NO_USAGE_REPORT: "true",
        },
        timeout: 45000,
        stdio: "inherit",
      },
    );
    console.log(code, "browser CRUD, restart-safe reads, denial and k6 passed");
  }
  assert.deepEqual(failures, []);
  writeFileSync(
    join(reportDir, "browser.json"),
    JSON.stringify({ count, failures }),
  );
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null) {
    const exited = once(server, "exit", { signal: AbortSignal.timeout(5000) });
    server.kill();
    await exited;
  }
  rmSync(dir, { recursive: true, force: true });
}
