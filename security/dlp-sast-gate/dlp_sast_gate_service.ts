import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { websiteBuilderDlpSastGateF72 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleSastScanRepository,
  DrizzleUsageLedgerRepository,
  type FeatureRecord,
  type FeatureStateTable,
  type ProdDb,
  type SastScanRow,
  toFeatureRecord,
} from "../../src/server/prod/db_repositories";
import {
  TenantCircuitBreaker,
  sha256Checksum,
} from "../../src/server/prod/runtime_primitives";
import {
  CreateDlpSastGateSchema,
  DlpSastGateNotFoundError,
  type DlpSastGatePayload,
  DlpSastGateValidationError,
  type FindingCategory,
  type FindingSeverity,
  type FindingStage,
  RunSastScanSchema,
  type SastScanResult,
  type SecurityFinding,
  UpdateDlpSastGateSchema,
} from "./dlp_sast_gate_contracts";

const FEATURE_ID = "R36-F72";

interface DetectionRule {
  stage: FindingStage;
  category: FindingCategory;
  ruleId: string;
  severity: FindingSeverity;
  pattern: RegExp;
  autoExplanation: string;
  remediation: string;
}

const DLP_RULES: readonly DetectionRule[] = [
  {
    stage: "dlp",
    category: "secrets",
    ruleId: "r38.dlp.aws-access-key",
    severity: "critical",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    autoExplanation:
      "Potential AWS IAM access key ID detected in prompt text; sending live cloud credentials risks account takeover.",
    remediation:
      "Remove the access key from the prompt and inject credentials via environment variables or a secret manager.",
  },
  {
    stage: "dlp",
    category: "private_keys",
    ruleId: "r38.dlp.private-key-block",
    severity: "critical",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
    autoExplanation:
      "Asymmetric private key PEM block detected in prompt text; exposing private keys compromises signing and TLS integrity.",
    remediation:
      "Strip the private key material and reference a key vault URI or rotate the exposed key immediately.",
  },
  {
    stage: "dlp",
    category: "pii",
    ruleId: "r38.dlp.email-address",
    severity: "high",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    autoExplanation:
      "Email address detected in prompt text; unredacted PII violates R38 data minimization controls.",
    remediation:
      "Replace the real email with a synthetic placeholder such as user@example.test before prompting.",
  },
  {
    stage: "dlp",
    category: "pii",
    ruleId: "r38.dlp.ssn",
    severity: "critical",
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    autoExplanation:
      "US Social Security Number pattern detected in prompt text; transmitting regulated PII is blocked by R38 DLP.",
    remediation:
      "Redact or tokenize the identifier before submitting the prompt to AI generation.",
  },
];

const SAST_RULES: readonly DetectionRule[] = [
  {
    stage: "sast",
    category: "xss",
    ruleId: "owasp.a03.xss.dangerously-set-inner-html",
    severity: "critical",
    pattern: /\bdangerouslySetInnerHTML\b/g,
    autoExplanation:
      "React dangerouslySetInnerHTML bypasses automatic HTML escaping and enables stored or reflected XSS if untrusted data is rendered.",
    remediation:
      "Render escaped JSX directly or sanitize HTML through a strict allowlist sanitizer (e.g., DOMPurify) before injection.",
  },
  {
    stage: "sast",
    category: "xss",
    ruleId: "owasp.a03.xss.inner-html-assign",
    severity: "critical",
    pattern: /\binnerHTML\s*=/g,
    autoExplanation:
      "Direct assignment to element.innerHTML parses untrusted strings as executable DOM markup (XSS).",
    remediation:
      "Use textContent or safe DOM node creation APIs instead of raw innerHTML assignment.",
  },
  {
    stage: "sast",
    category: "xss",
    ruleId: "owasp.a03.xss.eval-call",
    severity: "critical",
    pattern: /\beval\s*\(/g,
    autoExplanation:
      "Dynamic code execution via eval() allows arbitrary script injection when combined with external input.",
    remediation:
      "Replace eval() with structured parsing (e.g., JSON.parse) or an explicit allowlisted dispatcher.",
  },
  {
    stage: "sast",
    category: "sqli",
    ruleId: "owasp.a03.sqli.interpolated-template",
    severity: "critical",
    pattern: /`[^`]*(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{/gi,
    autoExplanation:
      "SQL statement built with template literal interpolation risks SQL injection if any interpolated value is user-controlled.",
    remediation:
      "Use parameterized queries or Drizzle/prepared statement placeholders instead of string interpolation.",
  },
  {
    stage: "sast",
    category: "sqli",
    ruleId: "owasp.a03.sqli.string-concat",
    severity: "critical",
    pattern: /(?:SELECT|INSERT|UPDATE|DELETE)\b[^\n;]*["']\s*\+/gi,
    autoExplanation:
      "SQL statement constructed via string concatenation enables SQL injection attacks.",
    remediation:
      "Refactor to bound query parameters using the database driver's safe query builder.",
  },
  {
    stage: "sast",
    category: "ssrf",
    ruleId: "owasp.a10.ssrf.unvalidated-fetch-req",
    severity: "critical",
    pattern: /\bfetch\s*\(\s*req\./g,
    autoExplanation:
      "Passing request-derived input directly into fetch() enables Server-Side Request Forgery (SSRF) against internal networks.",
    remediation:
      "Validate target URLs against an explicit host/scheme allowlist and block private/link-local IP ranges before fetching.",
  },
  {
    stage: "sast",
    category: "ssrf",
    ruleId: "owasp.a10.ssrf.metadata-endpoint",
    severity: "critical",
    pattern: /http:\/\/169\.254\.169\.254/g,
    autoExplanation:
      "Direct access to cloud instance metadata endpoint (169.254.169.254) exposes IAM credentials via SSRF.",
    remediation:
      "Remove direct metadata endpoint calls and enforce IMDSv2 / egress deny rules.",
  },
];

function computeLineNumber(content: string, matchIndex: number): number {
  let line = 1;
  for (let i = 0; i < matchIndex && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function buildFindingId(params: {
  stage: FindingStage;
  category: FindingCategory;
  ruleId: string;
  filePath: string;
  line: number;
  snippet: string;
}): string {
  return `fnd_${sha256Checksum(params).slice(0, 24)}`;
}

function scanTextWithRules(params: {
  text: string;
  filePath: string;
  rules: readonly DetectionRule[];
  enabledRuleNames: ReadonlySet<string>;
  allowAllRules: boolean;
  waiveSet: ReadonlySet<string>;
  allowWaiver: boolean;
  waiverReason?: string;
}): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  for (const rule of params.rules) {
    if (!params.allowAllRules && !params.enabledRuleNames.has(rule.category)) {
      continue;
    }
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match: RegExpExecArray | null = regex.exec(params.text);
    while (match !== null) {
      const snippet = match[0].slice(0, 120);
      const line = computeLineNumber(params.text, match.index);
      const id = buildFindingId({
        stage: rule.stage,
        category: rule.category,
        ruleId: rule.ruleId,
        filePath: params.filePath,
        line,
        snippet,
      });
      const waived = params.allowWaiver && params.waiveSet.has(id);
      findings.push({
        id,
        stage: rule.stage,
        category: rule.category,
        ruleId: rule.ruleId,
        severity: rule.severity,
        filePath: params.filePath,
        line,
        snippet,
        autoExplanation: rule.autoExplanation,
        remediation: rule.remediation,
        waived,
        ...(waived
          ? { waiverReason: params.waiverReason ?? "auto-explain-waived" }
          : {}),
      });
      if (match[0].length === 0) {
        regex.lastIndex += 1;
      }
      match = regex.exec(params.text);
    }
  }
  return findings;
}

export class DlpSastGateService {
  private readonly repo: DrizzleFeatureStateRepository;
  private readonly scanRepo: DrizzleSastScanRepository;
  private readonly usageRepo: DrizzleUsageLedgerRepository;
  private readonly breaker: TenantCircuitBreaker;

  constructor(
    db: ProdDb,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.repo = new DrizzleFeatureStateRepository(
      db,
      websiteBuilderDlpSastGateF72 as unknown as FeatureStateTable,
    );
    this.scanRepo = new DrizzleSastScanRepository(db);
    this.usageRepo = new DrizzleUsageLedgerRepository(db);
    this.breaker = new TenantCircuitBreaker(3, 30_000, 30_000, nowMs);
  }

  createGate(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
    idempotencyKey?: string,
  ): { record: FeatureRecord<DlpSastGatePayload>; replayed: boolean } {
    const startedAt = performance.now();
    const parsed = CreateDlpSastGateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DlpSastGateValidationError(parsed.error.message);
    }

    const payload: DlpSastGatePayload = {
      name: parsed.data.name,
      blockOnCritical: parsed.data.blockOnCritical,
      dlpRules: [...parsed.data.dlpRules],
      sastRulesets: [...parsed.data.sastRulesets],
      allowAutoExplainWaiver: parsed.data.allowAutoExplainWaiver,
    };

    const effectiveKey =
      idempotencyKey && idempotencyKey.trim().length > 0
        ? idempotencyKey.trim()
        : `idem_${crypto.randomUUID()}`;

    const created = this.repo.create({
      tenantId,
      idempotencyKey: effectiveKey,
      status: "active",
      payload,
      nowMs: this.nowMs(),
    });

    const record = toFeatureRecord<DlpSastGatePayload>(created.row);
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: created.deduplicated ? "create_gate_replay" : "create_gate",
      units: 1,
      latencyMs,
      statusCode: created.deduplicated ? 200 : 201,
      nowMs: this.nowMs(),
    });

    return { record, replayed: created.deduplicated };
  }

  getGate(
    tenantId: string,
    id: string,
  ): FeatureRecord<DlpSastGatePayload> | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return toFeatureRecord<DlpSastGatePayload>(row);
  }

  listGates(
    tenantId: string,
    limit = 50,
  ): Array<FeatureRecord<DlpSastGatePayload>> {
    return this.repo
      .listByTenant(tenantId, limit)
      .map((row) => toFeatureRecord<DlpSastGatePayload>(row));
  }

  updateGate(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): FeatureRecord<DlpSastGatePayload> {
    const startedAt = performance.now();
    const parsed = UpdateDlpSastGateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DlpSastGateValidationError(parsed.error.message);
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new DlpSastGateNotFoundError(id);
    }

    const current = toFeatureRecord<DlpSastGatePayload>(existing);
    const nextPayload: DlpSastGatePayload = {
      name: parsed.data.name ?? current.payload.name,
      blockOnCritical:
        parsed.data.blockOnCritical ?? current.payload.blockOnCritical,
      dlpRules: parsed.data.dlpRules
        ? [...parsed.data.dlpRules]
        : [...current.payload.dlpRules],
      sastRulesets: parsed.data.sastRulesets
        ? [...parsed.data.sastRulesets]
        : [...current.payload.sastRulesets],
      allowAutoExplainWaiver:
        parsed.data.allowAutoExplainWaiver ??
        current.payload.allowAutoExplainWaiver,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: parsed.data.expectedVersion,
      status: parsed.data.status,
      payload: nextPayload,
      nowMs: this.nowMs(),
    });
    if (!updated) {
      throw new DlpSastGateNotFoundError(id);
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "update_gate",
      units: 1,
      latencyMs,
      statusCode: 200,
      nowMs: this.nowMs(),
    });

    return toFeatureRecord<DlpSastGatePayload>(updated);
  }

  deleteGate(tenantId: string, actorId: string, id: string): boolean {
    const startedAt = performance.now();
    const deleted = this.repo.softDelete({
      tenantId,
      id,
      nowMs: this.nowMs(),
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "delete_gate",
      units: 1,
      latencyMs,
      statusCode: deleted ? 200 : 404,
      nowMs: this.nowMs(),
    });
    return deleted;
  }

  runScan(
    tenantId: string,
    actorId: string,
    gateId: string,
    rawInput: unknown,
  ): SastScanResult {
    const startedAt = performance.now();
    const parsed = RunSastScanSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DlpSastGateValidationError(parsed.error.message);
    }

    const gateRow = this.repo.findById(tenantId, gateId);
    if (!gateRow) {
      throw new DlpSastGateNotFoundError(gateId);
    }
    const gate = toFeatureRecord<DlpSastGatePayload>(gateRow);
    const now = this.nowMs();

    if (parsed.data.simulateEngineOutage || this.breaker.isOpen(tenantId)) {
      if (parsed.data.simulateEngineOutage) {
        this.breaker.recordFailure(tenantId);
      }
      const scanStage = "outage-fail-closed";
      const scanSha256 = sha256Checksum({
        tenantId,
        gateId,
        scanStage,
        failClosed: true,
        now,
      });
      const row = this.scanRepo.record({
        tenantId,
        gateId,
        scanStage,
        criticalCount: 0,
        highCount: 0,
        waivedCount: 0,
        blocked: true,
        scanSha256,
        nowMs: now,
      });
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.usageRepo.record({
        tenantId,
        actorId,
        featureId: FEATURE_ID,
        operation: "run_scan_fail_closed",
        units: 1,
        latencyMs,
        statusCode: 503,
        nowMs: now,
      });
      return {
        scanId: row.id,
        gateId,
        scanStage,
        blocked: true,
        failClosed: true,
        criticalCount: 0,
        highCount: 0,
        unwaivedCriticalCount: 0,
        waivedCount: 0,
        findings: [],
        scanSha256,
        latencyMs,
        createdAt: row.createdAt,
      };
    }

    const waiveSet = new Set(parsed.data.waiveFindingIds ?? []);
    const enabledDlp = new Set(gate.payload.dlpRules);
    const enabledSast = new Set(gate.payload.sastRulesets);
    const allowAllSast = enabledSast.has("owasp-top10");

    const findings: SecurityFinding[] = [];
    const hasPrompt =
      typeof parsed.data.promptText === "string" &&
      parsed.data.promptText.length > 0;
    const hasFiles = parsed.data.sourceFiles.length > 0;

    if (hasPrompt && parsed.data.promptText !== undefined) {
      findings.push(
        ...scanTextWithRules({
          text: parsed.data.promptText,
          filePath: "<prompt>",
          rules: DLP_RULES,
          enabledRuleNames: enabledDlp,
          allowAllRules: false,
          waiveSet,
          allowWaiver: gate.payload.allowAutoExplainWaiver,
          waiverReason: parsed.data.waiverReason,
        }),
      );
    }

    for (const file of parsed.data.sourceFiles) {
      findings.push(
        ...scanTextWithRules({
          text: file.content,
          filePath: file.path,
          rules: SAST_RULES,
          enabledRuleNames: enabledSast,
          allowAllRules: allowAllSast,
          waiveSet,
          allowWaiver: gate.payload.allowAutoExplainWaiver,
          waiverReason: parsed.data.waiverReason,
        }),
      );
    }

    const criticalCount = findings.filter(
      (f) => f.severity === "critical",
    ).length;
    const highCount = findings.filter((f) => f.severity === "high").length;
    const waivedCount = findings.filter((f) => f.waived).length;
    const unwaivedCriticalCount = findings.filter(
      (f) => f.severity === "critical" && !f.waived,
    ).length;
    const blocked = gate.payload.blockOnCritical && unwaivedCriticalCount > 0;

    let scanStage = "empty";
    if (hasPrompt && hasFiles) {
      scanStage = "prompt+code";
    } else if (hasPrompt) {
      scanStage = "prompt-dlp";
    } else if (hasFiles) {
      scanStage = "code-sast";
    }

    const scanSha256 = sha256Checksum({
      tenantId,
      gateId,
      scanStage,
      criticalCount,
      highCount,
      waivedCount,
      blocked,
      findingIds: findings.map((f) => ({ id: f.id, waived: f.waived })),
    });

    this.breaker.recordSuccess(tenantId);

    const row = this.scanRepo.record({
      tenantId,
      gateId,
      scanStage,
      criticalCount,
      highCount,
      waivedCount,
      blocked,
      scanSha256,
      nowMs: now,
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    this.usageRepo.record({
      tenantId,
      actorId,
      featureId: FEATURE_ID,
      operation: "run_scan",
      units: Math.max(1, parsed.data.sourceFiles.length + (hasPrompt ? 1 : 0)),
      latencyMs,
      statusCode: blocked ? 422 : 200,
      nowMs: now,
    });

    return {
      scanId: row.id,
      gateId,
      scanStage,
      blocked,
      failClosed: false,
      criticalCount,
      highCount,
      unwaivedCriticalCount,
      waivedCount,
      findings,
      scanSha256,
      latencyMs,
      createdAt: row.createdAt,
    };
  }

  listScans(tenantId: string, gateId: string, limit = 200): SastScanRow[] {
    return this.scanRepo.listByGate(tenantId, gateId, limit);
  }
}
