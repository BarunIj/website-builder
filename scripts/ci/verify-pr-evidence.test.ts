import { describe, expect, it } from "vitest";
import {
  validateDiffText,
  validatePrBody,
  validateTestReport,
} from "./verify-pr-evidence.mjs";

const VALID_PR_BODY = `
## Summary
Implements Batch 1 features at 100% 4-layer production readiness.

## Linked Issues
- Part of #2 (R36-F01, R36-F02, R36-F03, R36-F04, R36-F05)

## 4-Layer Production Verification Checklist
- [x] Layer 1: Drizzle schema + SQL migration + live repository
- [x] Layer 2: Real Node crypto + tenant isolation + idempotency
- [x] Layer 3: Centralized fail-closed auth + dedicated routes
- [x] Layer 4: Mounted interactive CRUD UI + regression tests

## Negative-Case Proof
Verified 401 unauthenticated, 401 spoofed x-tenant-id header rejection, 403 cross-tenant IDOR, 403 forbidden role, 400 invalid Zod payload, 409 optimistic lock conflict, and 429 rate-limit exhaustion.

## Verification Evidence
- [x] oxfmt, oxlint, tsgo, vitest JSON report, and verify-pr-evidence passed.
`;

describe("verify-pr-evidence policy validator", () => {
  it("accepts a complete, compliant PR body", () => {
    const res = validatePrBody(VALID_PR_BODY);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("rejects PR body with missing sections or unchecked checkboxes", () => {
    const bad = VALID_PR_BODY.replace(
      "- [x] Layer 1:",
      "- [ ] Layer 1:",
    ).replace("## Verification Evidence", "## Other");
    const res = validatePrBody(bad);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("unchecked"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Verification Evidence"))).toBe(
      true,
    );
  });

  it("rejects Closes/Fixes/Resolves targeting master trackers #2 or #3", () => {
    const bad2 = VALID_PR_BODY.replace("Part of #2", "Closes #2");
    const bad3 = VALID_PR_BODY.replace("Part of #2", "Fixes #3");
    expect(validatePrBody(bad2).ok).toBe(false);
    expect(validatePrBody(bad3).ok).toBe(false);
  });

  it("rejects missing negative-case proof", () => {
    const bad = VALID_PR_BODY.replace(
      /Verified 401[\s\S]*exhaustion\./,
      "All good.",
    );
    const res = validatePrBody(bad);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("Negative-Case Proof"))).toBe(
      true,
    );
  });

  it("accepts a clean production diff", () => {
    const diff = [
      "+++ b/src/server/prod/sample.ts",
      "+import crypto from 'node:crypto';",
      "+export const hash = (v: string) => crypto.createHash('sha256').update(v).digest('hex');",
    ].join("\n");
    expect(validateDiffText(diff).ok).toBe(true);
  });

  it("rejects skipped tests, continue-on-error, TODOs, spoofable headers, and FNV-1a/MD5 hashes", () => {
    const badDiff = [
      "+++ b/src/server/prod/bad.ts",
      "+it.skip('broken', () => {});",
      "+continue-on-error: true",
      "+// TODO fix later",
      "+const tenant = req.headers['x-tenant-id'];",
      "+const h = fnv1a('abc');",
    ].join("\n");
    const res = validateDiffText(badDiff);
    expect(res.ok).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(5);
  });

  it("validates passing JSON test reports and rejects empty, failing, or skipped reports", () => {
    expect(
      validateTestReport({
        success: true,
        numTotalTests: 12,
        numPassedTests: 12,
        numFailedTests: 0,
        numPendingTests: 0,
      }).ok,
    ).toBe(true);

    expect(
      validateTestReport({
        success: true,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        numPendingTests: 0,
      }).ok,
    ).toBe(false);

    expect(
      validateTestReport({
        success: false,
        numTotalTests: 10,
        numPassedTests: 9,
        numFailedTests: 1,
        numPendingTests: 0,
      }).ok,
    ).toBe(false);

    expect(
      validateTestReport({
        success: true,
        numTotalTests: 10,
        numPassedTests: 9,
        numFailedTests: 0,
        numPendingTests: 1,
      }).ok,
    ).toBe(false);
  });
});

it("rejects inconsistent test counters, failed suites, and hidden pending results", () => {
  const report = {
    success: true,
    numTotalTests: 1,
    numFailedTests: 0,
    numPassedTests: 1,
    numPendingTests: 0,
  };
  for (const bad of [
    { numFailedTests: -1 },
    { numTotalTests: "1" },
    { numTodoTests: 0.2 },
    { numFailedTestSuites: 1 },
    { testResults: [] },
    {
      testResults: [
        { status: "passed", assertionResults: [{ status: "pending" }] },
      ],
    },
  ]) {
    expect(validateTestReport({ ...report, ...bad }).ok).toBe(false);
  }
  expect(
    validateTestReport({
      ...report,
      testResults: [
        { status: "passed", assertionResults: [{ status: "passed" }] },
      ],
    }).ok,
  ).toBe(true);
});
