import { createHash, randomUUID } from "node:crypto";
import {
  F43_CIRCUIT_BREAKER_COOLDOWN_MS,
  F43_CIRCUIT_BREAKER_THRESHOLD,
  F43_DEFAULT_MODEL,
  F43_DEFAULT_SLA_MS,
  F43_FEATURE_ID,
  F43_ROUTE,
  type LocalBackend,
  type SchemaField,
} from "./offline_open_weight_appgen_schema";

export class AirGapPolicyError extends Error {
  readonly code = "AIR_GAP_VIOLATION" as const;
  readonly violations: string[];

  constructor(message: string, violations: string[]) {
    super(message);
    this.name = "AirGapPolicyError";
    this.violations = violations;
  }
}

export class CircuitBreakerOpenError extends Error {
  readonly code = "CIRCUIT_BREAKER_OPEN" as const;
  readonly tenantId: string;
  readonly retryAfterMs: number;

  constructor(tenantId: string, retryAfterMs: number) {
    super(
      `Circuit breaker OPEN for tenant "${tenantId}". Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
    );
    this.name = "CircuitBreakerOpenError";
    this.tenantId = tenantId;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface CloudEventV1<T = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time: string;
  datacontenttype: "application/json";
  subject?: string;
  tenantid?: string;
  data: T;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function buildCloudEvent<T = Record<string, unknown>>(
  type: string,
  data: T,
  opts?: {
    source?: string;
    subject?: string;
    tenantId?: string;
    id?: string;
    time?: string;
  },
): CloudEventV1<T> {
  return {
    specversion: "1.0",
    id: opts?.id ?? randomUUID(),
    source: opts?.source ?? `${F43_ROUTE}`,
    type,
    time: opts?.time ?? new Date().toISOString(),
    datacontenttype: "application/json",
    ...(opts?.subject ? { subject: opts.subject } : {}),
    ...(opts?.tenantId ? { tenantid: opts.tenantId } : {}),
    data,
  };
}

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

interface TenantBreakerEntry {
  failures: number;
  state: CircuitState;
  openedAtMs: number | null;
}

export class TenantCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, TenantBreakerEntry>();

  constructor(opts?: {
    failureThreshold?: number;
    cooldownMs?: number;
    now?: () => number;
  }) {
    this.failureThreshold =
      opts?.failureThreshold ?? F43_CIRCUIT_BREAKER_THRESHOLD;
    this.cooldownMs = opts?.cooldownMs ?? F43_CIRCUIT_BREAKER_COOLDOWN_MS;
    this.now = opts?.now ?? (() => Date.now());
  }

  private getOrCreate(tenantId: string): TenantBreakerEntry {
    let entry = this.entries.get(tenantId);
    if (!entry) {
      entry = { failures: 0, state: "CLOSED", openedAtMs: null };
      this.entries.set(tenantId, entry);
    }
    return entry;
  }

  getState(tenantId: string): CircuitState {
    const entry = this.getOrCreate(tenantId);
    if (entry.state === "OPEN" && entry.openedAtMs !== null) {
      if (this.now() - entry.openedAtMs >= this.cooldownMs) {
        entry.state = "HALF_OPEN";
      }
    }
    return entry.state;
  }

  getFailureCount(tenantId: string): number {
    return this.getOrCreate(tenantId).failures;
  }

  assertAllowed(tenantId: string): void {
    const state = this.getState(tenantId);
    if (state === "OPEN") {
      const entry = this.getOrCreate(tenantId);
      const elapsed =
        entry.openedAtMs !== null ? this.now() - entry.openedAtMs : 0;
      const retryAfterMs = Math.max(0, this.cooldownMs - elapsed);
      throw new CircuitBreakerOpenError(tenantId, retryAfterMs);
    }
  }

  recordSuccess(tenantId: string): void {
    const entry = this.getOrCreate(tenantId);
    entry.failures = 0;
    entry.state = "CLOSED";
    entry.openedAtMs = null;
  }

  recordFailure(tenantId: string): CircuitState {
    const entry = this.getOrCreate(tenantId);
    entry.failures += 1;
    if (entry.failures >= this.failureThreshold) {
      entry.state = "OPEN";
      entry.openedAtMs = this.now();
    }
    return entry.state;
  }

  reset(tenantId: string): void {
    this.entries.delete(tenantId);
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const URL_REGEX = /https?:\/\/[^\s"'<>)\]}]+/gi;

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface AirGapPolicyInput {
  endpointUrl?: string;
  prompt?: string;
  allowNetworkEgress: boolean;
}

export interface AirGapPolicyResult {
  passed: true;
  checkedUrls: string[];
  mode: "air_gapped_local_only";
}

export function enforceAirGapPolicy(
  input: AirGapPolicyInput,
): AirGapPolicyResult {
  const violations: string[] = [];
  const checkedUrls: string[] = [];

  if (input.allowNetworkEgress) {
    violations.push(
      "allowNetworkEgress=true is forbidden in R36-F43 offline air-gapped mode",
    );
  }

  if (input.endpointUrl) {
    checkedUrls.push(input.endpointUrl);
    if (!isLoopbackUrl(input.endpointUrl)) {
      violations.push(
        `Non-loopback endpoint URL blocked by air-gap policy: ${input.endpointUrl}`,
      );
    }
  }

  if (input.prompt) {
    const matches = input.prompt.match(URL_REGEX) ?? [];
    for (const url of matches) {
      checkedUrls.push(url);
      if (!isLoopbackUrl(url)) {
        violations.push(`External URL detected in prompt and blocked: ${url}`);
      }
    }
  }

  if (violations.length > 0) {
    throw new AirGapPolicyError(
      `Air-gap policy rejected request (${violations.length} violation(s)): ${violations.join("; ")}`,
      violations,
    );
  }

  return {
    passed: true,
    checkedUrls,
    mode: "air_gapped_local_only",
  };
}

export interface SchemaLockedPromptInput {
  componentName: string;
  prompt: string;
  schemaFields: SchemaField[];
  modelName?: string;
  backend?: LocalBackend;
}

export interface SchemaLockedPromptResult {
  systemInstruction: string;
  userPrompt: string;
  compiledPrompt: string;
  jsonSchema: Record<string, unknown>;
  promptSha256: string;
  targetModel: string;
  backend: LocalBackend;
}

function mapFieldTypeToJsonSchemaType(fieldType: SchemaField["type"]): string {
  switch (fieldType) {
    case "string":
    case "date":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return "array";
    case "object":
      return "object";
  }
}

export function buildSchemaLockedPrompt(
  input: SchemaLockedPromptInput,
): SchemaLockedPromptResult {
  const targetModel = input.modelName ?? F43_DEFAULT_MODEL;
  const backend: LocalBackend = input.backend ?? "vllm";

  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const field of input.schemaFields) {
    properties[field.name] = {
      type: mapFieldTypeToJsonSchemaType(field.type),
      ...(field.type === "date" ? { format: "date-time" } : {}),
      ...(field.description ? { description: field.description } : {}),
    };
    if (field.required) {
      required.push(field.name);
    }
  }

  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: `${input.componentName}Props`,
    type: "object",
    additionalProperties: false,
    properties,
    required,
  };

  const schemaJson = JSON.stringify(jsonSchema, null, 2);

  const systemInstruction = [
    `[${F43_FEATURE_ID}] SCHEMA-LOCKED LOCAL OPEN-WEIGHT COMPILER`,
    `Target model: ${targetModel} (${backend}) — strict deterministic 7B mode.`,
    "RULES:",
    "1. Respond ONLY with valid JSON matching the locked schema below.",
    "2. Do NOT emit markdown fences, commentary, or external URLs.",
    "3. Do NOT introduce props outside the locked schema (`additionalProperties: false`).",
    "4. Zero network egress: no fetch(), axios, CDN links, or remote imports.",
    "LOCKED_JSON_SCHEMA:",
    schemaJson,
  ].join("\n");

  const userPrompt = [
    `COMPONENT_NAME: ${input.componentName}`,
    `REQUIRED_PROPS: ${required.length > 0 ? required.join(", ") : "(none)"}`,
    `TASK: ${input.prompt.trim()}`,
    `OUTPUT_CONTRACT: {"componentName":"${input.componentName}","propsSchema":<LOCKED_JSON_SCHEMA>,"tsx":"<DETERMINISTIC_REACT_TSX>"}`,
  ].join("\n");

  const compiledPrompt = `${systemInstruction}\n\n${userPrompt}`;
  const promptSha256 = sha256Hex(compiledPrompt);

  return {
    systemInstruction,
    userPrompt,
    compiledPrompt,
    jsonSchema,
    promptSha256,
    targetModel,
    backend,
  };
}

function mapFieldTypeToTs(fieldType: SchemaField["type"]): string {
  switch (fieldType) {
    case "string":
    case "date":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return "unknown[]";
    case "object":
      return "Record<string, unknown>";
  }
}

export interface SynthesizeComponentInput {
  componentName: string;
  prompt: string;
  schemaFields: SchemaField[];
  modelName?: string;
  backend?: LocalBackend;
  slaMs?: number;
}

export interface SynthesizedComponentResult {
  componentName: string;
  tsxCode: string;
  compiledPrompt: string;
  jsonSchema: Record<string, unknown>;
  promptSha256: string;
  outputSha256: string;
  schemaValid: boolean;
  validationErrors: string[];
  latencyMs: number;
  slaMs: number;
  withinSla: boolean;
}

export function synthesizeDeterministicComponent(
  input: SynthesizeComponentInput,
): SynthesizedComponentResult {
  const startedAt = performance.now();
  const slaMs = input.slaMs ?? F43_DEFAULT_SLA_MS;

  const locked = buildSchemaLockedPrompt({
    componentName: input.componentName,
    prompt: input.prompt,
    schemaFields: input.schemaFields,
    modelName: input.modelName,
    backend: input.backend,
  });

  const interfaceName = `${input.componentName}Props`;
  const propsLines = input.schemaFields.map((field) => {
    const optionalMark = field.required ? "" : "?";
    return `  ${field.name}${optionalMark}: ${mapFieldTypeToTs(field.type)};`;
  });

  const renderFieldLines = input.schemaFields.map((field) => {
    if (field.type === "boolean") {
      return `      <div data-field="${field.name}"><strong>${field.name}:</strong> {String(props.${field.name} ?? false)}</div>`;
    }
    if (field.type === "array" || field.type === "object") {
      return `      <div data-field="${field.name}"><strong>${field.name}:</strong> {JSON.stringify(props.${field.name} ?? null)}</div>`;
    }
    return `      <div data-field="${field.name}"><strong>${field.name}:</strong> {props.${field.name} ?? ""}</div>`;
  });

  const sanitizedPromptComment = input.prompt.replace(/\*\//g, "* /").trim();

  const tsxCode = [
    `/* Generated deterministically by ${F43_FEATURE_ID} (${locked.backend}:${locked.targetModel}) */`,
    `/* Prompt SHA-256: ${locked.promptSha256} */`,
    `/* Spec: ${sanitizedPromptComment} */`,
    `import React from "react";`,
    ``,
    `export interface ${interfaceName} {`,
    ...propsLines,
    `}`,
    ``,
    `export function ${input.componentName}(props: ${interfaceName}) {`,
    `  return (`,
    `    <section data-component="${input.componentName}" data-feature="${F43_FEATURE_ID}" data-offline="true">`,
    `      <h2>${input.componentName}</h2>`,
    ...renderFieldLines,
    `    </section>`,
    `  );`,
    `}`,
    ``,
    `export default ${input.componentName};`,
  ].join("\n");

  const validationErrors: string[] = [];
  if (!tsxCode.includes(`export interface ${interfaceName}`)) {
    validationErrors.push(`Missing interface ${interfaceName}`);
  }
  if (!tsxCode.includes(`export function ${input.componentName}`)) {
    validationErrors.push(`Missing component function ${input.componentName}`);
  }
  for (const field of input.schemaFields) {
    if (!tsxCode.includes(`data-field="${field.name}"`)) {
      validationErrors.push(`Missing rendered field "${field.name}"`);
    }
  }
  const externalUrlsInOutput = (tsxCode.match(URL_REGEX) ?? []).filter(
    (u) => !isLoopbackUrl(u),
  );
  if (externalUrlsInOutput.length > 0) {
    validationErrors.push(
      `External URL leaked into output: ${externalUrlsInOutput.join(", ")}`,
    );
  }

  const outputSha256 = sha256Hex(tsxCode);
  const latencyMs = Math.max(
    0,
    Math.round((performance.now() - startedAt) * 100) / 100,
  );
  const withinSla = latencyMs < slaMs;

  return {
    componentName: input.componentName,
    tsxCode,
    compiledPrompt: locked.compiledPrompt,
    jsonSchema: locked.jsonSchema,
    promptSha256: locked.promptSha256,
    outputSha256,
    schemaValid: validationErrors.length === 0,
    validationErrors,
    latencyMs,
    slaMs,
    withinSla,
  };
}
