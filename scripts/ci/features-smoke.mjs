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
  MCP_SIGNING_SECRET: randomBytes(32).toString("hex"),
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
    await row.getByRole("button", { name: /Delete|Revoke/ }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText("No records loaded.")).toBeVisible();
    if (code === "R36-F12") {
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
