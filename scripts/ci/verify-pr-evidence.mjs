#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const MASTER_TRACKER_NUMBERS = new Set([2, 3]);

const REQUIRED_PR_SECTIONS = [
  "## Summary",
  "## Linked Issues",
  "## 4-Layer Production Verification Checklist",
  "## Negative-Case Proof",
  "## Verification Evidence",
];

const FORBIDDEN_DIFF_PATTERNS = [
  {
    id: "NO_SKIPPED_TESTS",
    regex: /\b(?:it|test|describe)\.(?:skip|only)\s*\(/,
    message: "Skipped or focused tests (.skip / .only) are forbidden.",
  },
  {
    id: "NO_CONTINUE_ON_ERROR",
    regex: /continue-on-error\s*:\s*true/i,
    message: "continue-on-error: true is forbidden in verification workflows.",
  },
  {
    id: "NO_UNRESOLVED_TODO",
    regex: /(?:\/\/|#)\s*(?:TODO|FIXME)\b/,
    message: "Unresolved TODO/FIXME comments are forbidden in added lines.",
  },
  {
    id: "NO_SPOOFABLE_IDENTITY_HEADERS",
    regex:
      /(?:req\.headers|headers\.get|getHeader)\s*(?:\(|\[)\s*["'`](?:x-actor-roles|x-actor-permissions|x-tenant-id|x-actor-id)["'`]/i,
    message:
      "Reading spoofable raw identity/role headers (x-tenant-id, x-actor-id, x-actor-roles, x-actor-permissions) as trusted auth is forbidden.",
  },
  {
    id: "NO_TOY_HASH",
    regex: /\b(?:fnv1a|2166136261|16777619|createHash\(\s*["'`]md5["'`]\s*\))/i,
    message:
      "Non-cryptographic toy hashes (FNV-1a, MD5) are forbidden; use SHA-256 or HMAC-SHA256.",
  },
];

export function validatePrBody(prBody) {
  const errors = [];
  if (typeof prBody !== "string" || prBody.trim().length === 0) {
    return { ok: false, errors: ["PR body is empty."] };
  }

  for (const section of REQUIRED_PR_SECTIONS) {
    if (!prBody.includes(section)) {
      errors.push(`Missing required PR template section: ${section}`);
    }
  }

  // Reject unchecked checkboxes
  if (/^-\s*\[\s\]/m.test(prBody)) {
    errors.push("PR template contains unchecked checklist items (- [ ]).");
  }

  // Reject Closes/Fixes/Resolves on master trackers #2 or #3
  const closeRegex =
    /\b(?:closes?|fix(?:es|ed)?|resolves?|resolved)\s+#(\d+)\b/gi;
  let match;
  while ((match = closeRegex.exec(prBody)) !== null) {
    const issueNum = Number(match[1]);
    if (MASTER_TRACKER_NUMBERS.has(issueNum)) {
      errors.push(
        `Forbidden master-tracker auto-close syntax "${match[0]}". Use "Part of #${issueNum} (<FEATURE_IDs>)" instead.`,
      );
    }
  }

  // Require substantive negative-case proof
  const negIdx = prBody.indexOf("## Negative-Case Proof");
  if (negIdx !== -1) {
    const afterNeg = prBody.slice(negIdx + "## Negative-Case Proof".length);
    const nextHeading = afterNeg.search(/^##\s+/m);
    const negBlock = (
      nextHeading === -1 ? afterNeg : afterNeg.slice(0, nextHeading)
    )
      .replace(/<!--[\s\S]*?-->/g, "")
      .trim();
    if (
      negBlock.length < 20 ||
      !/(?:401|403|400|409|429|reject|fail|deni|invalid|idor)/i.test(negBlock)
    ) {
      errors.push(
        "Negative-Case Proof section must document concrete negative test cases (e.g., 401/403/400/409/429 or IDOR rejection).",
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

export function validateDiffText(diffText) {
  const errors = [];
  if (typeof diffText !== "string") {
    return { ok: false, errors: ["Diff content must be a string."] };
  }

  let currentFile = "";
  const lines = diffText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length).trim();
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }

    // Skip policy validator self-definition and its own negative tests
    if (
      currentFile === "scripts/ci/verify-pr-evidence.mjs" ||
      currentFile === "scripts/ci/verify-pr-evidence.test.ts" ||
      currentFile.startsWith("docs/engineering/") ||
      currentFile.endsWith(".md")
    ) {
      continue;
    }

    const added = line.slice(1);
    for (const rule of FORBIDDEN_DIFF_PATTERNS) {
      if (rule.regex.test(added)) {
        errors.push(
          `[${rule.id}] ${currentFile || "<unknown>"}: ${rule.message}`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function validateTestReport(report) {
  const errors = [];
  if (!report || typeof report !== "object") {
    return { ok: false, errors: ["Test report JSON is missing or invalid."] };
  }

  // Support Vitest JSON format (numTotalTests, numPassedTests, numFailedTests, numPendingTests, success)
  for (const key of [
    "numTotalTests",
    "numPassedTests",
    "numFailedTests",
    "numPendingTests",
    "numTodoTests",
    "numSkippedTests",
    "numFailedTestSuites",
    "numPendingTestSuites",
  ]) {
    if (
      (key in report ||
        ["numTotalTests", "numPassedTests", "numFailedTests"].includes(key)) &&
      (!Number.isSafeInteger(report[key]) || report[key] < 0)
    ) {
      errors.push(`Invalid or missing test count: ${key}`);
    }
  }
  if (report.numFailedTestSuites || report.numPendingTestSuites) {
    errors.push("Failed or pending suites are forbidden.");
  }
  if ("testResults" in report) {
    const rows = report.testResults;
    if (
      !Array.isArray(rows) ||
      !rows.every(
        (row) =>
          row?.status === "passed" &&
          Array.isArray(row.assertionResults) &&
          row.assertionResults.length > 0 &&
          row.assertionResults.every((check) => check?.status === "passed"),
      ) ||
      rows.reduce((sum, row) => sum + row.assertionResults.length, 0) !==
        report.numTotalTests
    ) {
      errors.push("Individual test results do not match the passing summary.");
    }
  }
  const total = Number(report.numTotalTests ?? 0);
  const passed = Number(report.numPassedTests ?? 0);
  const failed = Number(report.numFailedTests ?? 0);
  const skipped =
    Number(report.numPendingTests ?? 0) +
    Number(report.numTodoTests ?? 0) +
    Number(report.numSkippedTests ?? 0);

  if (!Number.isFinite(total) || total <= 0) {
    errors.push("Test report contains zero tests (numTotalTests must be > 0).");
  }
  if (report.success !== true) {
    errors.push("Test report indicates overall failure (success !== true).");
  }
  if (failed > 0) {
    errors.push(`Test report has ${failed} failing test(s); 0 allowed.`);
  }
  if (skipped > 0) {
    errors.push(
      `Test report has ${skipped} skipped/pending test(s); 0 allowed.`,
    );
  }
  if (total > 0 && passed !== total) {
    errors.push(
      `Test report passed count (${passed}) does not equal total (${total}).`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: { total, passed, failed, skipped },
  };
}

function parseArgs(argv) {
  const args = { prBody: null, diff: null, testReports: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pr-body" && argv[i + 1]) {
      args.prBody = argv[++i];
    } else if (a === "--diff" && argv[i + 1]) {
      args.diff = argv[++i];
    } else if (a === "--test-report" && argv[i + 1]) {
      args.testReports.push(argv[++i]);
    }
  }
  return args;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const allErrors = [];
  let checksRun = 0;

  if (args.prBody) {
    checksRun++;
    if (!fs.existsSync(args.prBody)) {
      allErrors.push(`PR body file not found: ${args.prBody}`);
    } else {
      const res = validatePrBody(fs.readFileSync(args.prBody, "utf8"));
      allErrors.push(...res.errors);
    }
  }

  if (args.diff) {
    checksRun++;
    if (!fs.existsSync(args.diff)) {
      allErrors.push(`Diff file not found: ${args.diff}`);
    } else {
      const res = validateDiffText(fs.readFileSync(args.diff, "utf8"));
      allErrors.push(...res.errors);
    }
  }

  for (const reportPath of args.testReports) {
    checksRun++;
    if (!fs.existsSync(reportPath)) {
      allErrors.push(`Test report file not found: ${reportPath}`);
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(reportPath, "utf8"));
        const res = validateTestReport(parsed);
        allErrors.push(...res.errors);
      } catch (err) {
        allErrors.push(
          `Failed to parse test report ${reportPath}: ${String(err)}`,
        );
      }
    }
  }

  if (checksRun === 0) {
    console.error(
      "Usage: node scripts/ci/verify-pr-evidence.mjs [--pr-body <file>] [--diff <file>] [--test-report <json>...]",
    );
    process.exit(2);
  }

  if (allErrors.length > 0) {
    console.error("VERIFICATION GATE FAILED:");
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(`VERIFICATION GATE PASSED (${checksRun} check(s) succeeded).`);
  process.exit(0);
}
