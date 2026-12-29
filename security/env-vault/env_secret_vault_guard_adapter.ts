import { createHash } from "node:crypto";
import {
  decryptAes256Gcm,
  encryptAes256Gcm,
} from "../../src/server/prod/runtime_primitives";

export type EncryptedEnvelope = ReturnType<typeof encryptAes256Gcm>;

export interface SourceFileEntry {
  path: string;
  content: string;
}

export interface SecretLeakFinding {
  path: string;
  pattern: string;
  line: number;
}

export interface ScanSourceReport {
  leaks: SecretLeakFinding[];
  missingEnvKeys: string[];
  zodEnvSchemaSnippet: string;
  scanSha256: string;
}

interface SecretPatternRule {
  pattern: string;
  regex: RegExp;
}

const SECRET_PATTERN_RULES: readonly SecretPatternRule[] = [
  { pattern: "sk_live_", regex: /sk_live_[A-Za-z0-9]*/ },
  { pattern: "sk_test_", regex: /sk_test_[A-Za-z0-9]*/ },
  { pattern: "ghp_", regex: /ghp_[A-Za-z0-9]*/ },
  { pattern: "AIza", regex: /AIza[0-9A-Za-z_-]*/ },
  { pattern: "AKIA", regex: /AKIA[0-9A-Z]*/ },
  {
    pattern: "-----BEGIN PRIVATE KEY-----",
    regex: /-----BEGIN PRIVATE KEY-----/,
  },
];

function buildZodEnvSchemaSnippet(missingEnvKeys: readonly string[]): string {
  if (missingEnvKeys.length === 0) {
    return [
      `import { z } from "zod";`,
      `export const EnvSchema = z.object({});`,
    ].join("\n");
  }

  const lines = missingEnvKeys.map(
    (key) => `  ${JSON.stringify(key)}: z.string().min(1),`,
  );

  return [
    `import { z } from "zod";`,
    `// Missing required environment variables detected — add these to .env`,
    `export const EnvSchema = z.object({`,
    ...lines,
    `});`,
  ].join("\n");
}

function deriveTenantKeyMaterial(tenantId: string): string {
  return createHash("sha256")
    .update(`r36-f52:env-vault:${tenantId}`, "utf8")
    .digest("hex");
}

export function scanSourceFilesForLeaks(
  files: readonly SourceFileEntry[],
  requiredEnvKeys: readonly string[],
  envVars: Readonly<Record<string, string>> = {},
): ScanSourceReport {
  const leaks: SecretLeakFinding[] = [];

  for (const file of files) {
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? "";
      for (const rule of SECRET_PATTERN_RULES) {
        if (rule.regex.test(lineText)) {
          leaks.push({
            path: file.path,
            pattern: rule.pattern,
            line: i + 1,
          });
        }
      }
    }
  }

  const seenMissing = new Set<string>();
  const missingEnvKeys: string[] = [];
  for (const key of requiredEnvKeys) {
    const value = envVars[key];
    if (
      (typeof value !== "string" || value.trim().length === 0) &&
      !seenMissing.has(key)
    ) {
      seenMissing.add(key);
      missingEnvKeys.push(key);
    }
  }

  const zodEnvSchemaSnippet = buildZodEnvSchemaSnippet(missingEnvKeys);
  const scanSha256 = createHash("sha256")
    .update(
      JSON.stringify({
        files: files.map((file) => ({
          path: file.path,
          content: file.content,
        })),
        requiredEnvKeys: [...requiredEnvKeys],
        envKeysPresent: Object.keys(envVars).sort(),
        leaks,
        missingEnvKeys,
      }),
      "utf8",
    )
    .digest("hex");

  return {
    leaks,
    missingEnvKeys,
    zodEnvSchemaSnippet,
    scanSha256,
  };
}

export function encryptVaultSecret(
  plaintext: string,
  tenantId: string,
): EncryptedEnvelope {
  return encryptAes256Gcm(plaintext, deriveTenantKeyMaterial(tenantId));
}

export function decryptVaultSecret(
  envelope: EncryptedEnvelope,
  tenantId: string,
): string {
  return decryptAes256Gcm(envelope, deriveTenantKeyMaterial(tenantId));
}
