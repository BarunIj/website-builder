import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function verifyReport({ page, origin, issue, peer, reportDir }) {
  const key = issue("one");
  const endpoint = origin + "/api/v2/website_builder/f15";
  const read = (url, credential) =>
    fetch(url, {
      headers: { "x-api-key": credential },
      signal: AbortSignal.timeout(3000),
    });
  const started = performance.now();
  const loadSamples = [];
  const baselineContract = [
    {
      method: "GET",
      path: "/api/v2/website_builder/f15",
      fieldTypes: { items: "array" },
      requiredFields: ["items"],
    },
  ];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    const result = await read(endpoint, key);
    assert.equal(result.status, 200);
    assert(Array.isArray((await result.json()).items));
    loadSamples.push({
      endpoint: baselineContract[0].path,
      latencyMs: performance.now() - t,
      statusCode: result.status,
    });
  }
  const candidateContract = [
    { ...baselineContract[0], fieldTypes: { items: "array" } },
  ];
  const input = {
    suiteName: "browser-release",
    baselineContract,
    candidateContract,
    loadSamples,
    idorProbes: [],
  };
  const seeded = await fetch(endpoint, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "idempotency-key": "bootstrap",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  assert.equal(seeded.status, 202);
  const item = endpoint + "/" + (await seeded.json()).record.id;
  for (const [tenant, credential, status] of [
    ["one", key, 200],
    ["two", peer, 403],
  ]) {
    const response = await read(item, credential);
    assert.equal(response.status, status);
    input.idorProbes.push({
      actorTenantId: tenant,
      resourceTenantId: "one",
      expectedStatus: status,
      observedStatus: response.status,
    });
    await response.text();
  }
  execFileSync(
    process.env.K6_BIN || "k6",
    [
      "run",
      "--quiet",
      "--summary-export",
      join(reportDir, "R36-F15.json"),
      "scripts/ci/f15-load.js",
    ],
    {
      env: {
        ...process.env,
        K6_NO_USAGE_REPORT: "true",
        F15_ORIGIN: origin,
        F15_KEY: key,
      },
      stdio: "inherit",
      timeout: 45000,
    },
  );
  await page.getByLabel("API Key").fill(key);
  input.pipelineDurationMs = Math.ceil(performance.now() - started);
  await page.getByLabel("Report JSON").fill(JSON.stringify(input));
  await page.getByRole("button", { name: "Check Schema Drift" }).click();
  await expect(page.getByText(/Check Schema Drift succeeded/)).toBeVisible();
  await page.getByRole("button", { name: "Create R36-F15" }).click();
  await expect(page.getByText("passed", { exact: true })).toBeVisible();
  const row = page.getByRole("listitem").filter({ hasText: "passed" });
  await row.getByRole("button", { name: "Update" }).click();
  await expect(row.getByText("v2")).toBeVisible();
  await row.getByRole("button", { name: "Delete" }).click();
  await expect(row).toHaveCount(0);
  await page.getByLabel("API Key").fill(peer);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText(/No active R36-F15 records/)).toBeVisible();
  writeFileSync(
    join(reportDir, "f15-http-report.json"),
    JSON.stringify(input, null, 2),
  );
  console.log(
    "PASS · F15 authenticated browser CRUD, schema comparison, tenant isolation and k6",
  );
}
