import crypto from "node:crypto";
import {
  type JsonSchemaProperty,
  type McpInvokeStatus,
  type McpToolDefinition,
} from "./typed_mcp_server_tool_schema_contract_schema";

export interface McpSchemaValidationIssue {
  path: string;
  rule: string;
  message: string;
}

export class McpSchemaValidationError extends Error {
  readonly code = "MCP_SCHEMA_VALIDATION_FAILED";

  constructor(
    public readonly toolName: string,
    public readonly issues: readonly McpSchemaValidationIssue[],
  ) {
    super(
      `Schema validation failed for tool "${toolName}": ${issues
        .map((issue) => `${issue.path} (${issue.message})`)
        .join("; ")}`,
    );
    this.name = "McpSchemaValidationError";
  }
}

export class McpCapabilityTokenError extends Error {
  constructor(
    public readonly code:
      | "MISSING_SIGNING_SECRET"
      | "INVALID_TOKEN_FORMAT"
      | "INVALID_SIGNATURE"
      | "TOKEN_EXPIRED"
      | "TENANT_MISMATCH"
      | "TOOL_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "McpCapabilityTokenError";
  }
}

export interface McpCapabilityTokenClaims {
  v: 1;
  tenantId: string;
  toolName: string;
  expiresAtMs: number;
  issuedAtMs: number;
  jti: string;
}

export interface MintMcpCapabilityTokenParams {
  tenantId: string;
  toolName: string;
  expiresAtMs: number;
  signingSecret: string;
  issuedAtMs?: number;
  jti?: string;
}

export interface VerifyMcpCapabilityTokenParams {
  token: string;
  tenantId: string;
  toolName: string;
  signingSecret: string;
  nowMs?: number;
}

function assertNonEmptySecret(signingSecret: string): void {
  if (!signingSecret || signingSecret.trim().length === 0) {
    throw new McpCapabilityTokenError(
      "MISSING_SIGNING_SECRET",
      "A non-empty signingSecret is required for MCP capability tokens.",
    );
  }
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function base64UrlDecode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function signTokenPayload(
  encodedPayload: string,
  signingSecret: string,
): string {
  return crypto
    .createHmac("sha256", signingSecret)
    .update(encodedPayload, "utf8")
    .digest("base64url");
}

/**
 * Mints an R22 capability token bound to tenantId, toolName, and expiresAtMs
 * using HMAC-SHA256.
 */
export function mintMcpCapabilityToken(
  params: MintMcpCapabilityTokenParams,
): string {
  assertNonEmptySecret(params.signingSecret);
  const claims: McpCapabilityTokenClaims = {
    v: 1,
    tenantId: params.tenantId,
    toolName: params.toolName,
    expiresAtMs: params.expiresAtMs,
    issuedAtMs: params.issuedAtMs ?? Date.now(),
    jti: params.jti ?? crypto.randomUUID(),
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(claims));
  const signature = signTokenPayload(encodedPayload, params.signingSecret);
  return `mcp1.${encodedPayload}.${signature}`;
}

/**
 * Verifies an R22 capability token using HMAC-SHA256 and crypto.timingSafeEqual,
 * asserting tenant binding, tool binding, and expiration.
 */
export function verifyMcpCapabilityToken(
  params: VerifyMcpCapabilityTokenParams,
): McpCapabilityTokenClaims {
  assertNonEmptySecret(params.signingSecret);

  const parts = params.token.split(".");
  if (parts.length !== 3 || parts[0] !== "mcp1" || !parts[1] || !parts[2]) {
    throw new McpCapabilityTokenError(
      "INVALID_TOKEN_FORMAT",
      "Malformed MCP capability token.",
    );
  }

  const [, encodedPayload, providedSig] = parts;
  const expectedSig = signTokenPayload(encodedPayload, params.signingSecret);

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new McpCapabilityTokenError(
      "INVALID_SIGNATURE",
      "Invalid MCP capability token signature.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    throw new McpCapabilityTokenError(
      "INVALID_TOKEN_FORMAT",
      "MCP capability token payload is not valid JSON.",
    );
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("tenantId" in parsed) ||
    !("toolName" in parsed) ||
    !("expiresAtMs" in parsed) ||
    !("issuedAtMs" in parsed) ||
    !("jti" in parsed) ||
    !("v" in parsed)
  ) {
    throw new McpCapabilityTokenError(
      "INVALID_TOKEN_FORMAT",
      "MCP capability token payload is missing required claims.",
    );
  }

  const claims = parsed as McpCapabilityTokenClaims;
  if (
    claims.v !== 1 ||
    typeof claims.tenantId !== "string" ||
    typeof claims.toolName !== "string" ||
    typeof claims.expiresAtMs !== "number" ||
    typeof claims.issuedAtMs !== "number" ||
    typeof claims.jti !== "string"
  ) {
    throw new McpCapabilityTokenError(
      "INVALID_TOKEN_FORMAT",
      "MCP capability token claims have invalid types.",
    );
  }

  const nowMs = params.nowMs ?? Date.now();
  if (nowMs >= claims.expiresAtMs) {
    throw new McpCapabilityTokenError(
      "TOKEN_EXPIRED",
      `MCP capability token expired at ${claims.expiresAtMs}.`,
    );
  }

  if (claims.tenantId !== params.tenantId) {
    throw new McpCapabilityTokenError(
      "TENANT_MISMATCH",
      "MCP capability token tenantId does not match caller tenant.",
    );
  }

  if (claims.toolName !== params.toolName) {
    throw new McpCapabilityTokenError(
      "TOOL_MISMATCH",
      "MCP capability token toolName does not match target tool.",
    );
  }

  return claims;
}

function matchesEnumValue(
  actual: unknown,
  allowed: readonly unknown[],
): boolean {
  return allowed.some((candidate) => Object.is(actual, candidate));
}

function validatePropertyValue(
  key: string,
  value: unknown,
  schema: JsonSchemaProperty,
  issues: McpSchemaValidationIssue[],
): void {
  const path = `arguments.${key}`;

  switch (schema.type) {
    case "string":
      if (typeof value !== "string") {
        issues.push({
          path,
          rule: "type",
          message: `expected string, received ${typeof value}`,
        });
        return;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        issues.push({
          path,
          rule: "minLength",
          message: `length ${value.length} is less than minLength ${schema.minLength}`,
        });
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        issues.push({
          path,
          rule: "maxLength",
          message: `length ${value.length} exceeds maxLength ${schema.maxLength}`,
        });
      }
      if (schema.pattern !== undefined) {
        let regex: RegExp;
        try {
          regex = new RegExp(schema.pattern);
        } catch {
          issues.push({
            path,
            rule: "pattern",
            message: `invalid regex pattern "${schema.pattern}"`,
          });
          return;
        }
        if (!regex.test(value)) {
          issues.push({
            path,
            rule: "pattern",
            message: `value does not match pattern /${schema.pattern}/`,
          });
        }
      }
      break;

    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push({
          path,
          rule: "type",
          message: `expected finite number, received ${typeof value}`,
        });
        return;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        issues.push({
          path,
          rule: "minimum",
          message: `value ${value} is less than minimum ${schema.minimum}`,
        });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        issues.push({
          path,
          rule: "maximum",
          message: `value ${value} exceeds maximum ${schema.maximum}`,
        });
      }
      break;

    case "integer":
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        !Number.isInteger(value)
      ) {
        issues.push({
          path,
          rule: "type",
          message: `expected integer, received ${typeof value === "number" ? value : typeof value}`,
        });
        return;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        issues.push({
          path,
          rule: "minimum",
          message: `value ${value} is less than minimum ${schema.minimum}`,
        });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        issues.push({
          path,
          rule: "maximum",
          message: `value ${value} exceeds maximum ${schema.maximum}`,
        });
      }
      break;

    case "boolean":
      if (typeof value !== "boolean") {
        issues.push({
          path,
          rule: "type",
          message: `expected boolean, received ${typeof value}`,
        });
        return;
      }
      break;

    case "array":
      if (!Array.isArray(value)) {
        issues.push({
          path,
          rule: "type",
          message: `expected array, received ${value === null ? "null" : typeof value}`,
        });
        return;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        issues.push({
          path,
          rule: "minLength",
          message: `array length ${value.length} is less than minLength ${schema.minLength}`,
        });
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        issues.push({
          path,
          rule: "maxLength",
          message: `array length ${value.length} exceeds maxLength ${schema.maxLength}`,
        });
      }
      break;

    case "object":
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        issues.push({
          path,
          rule: "type",
          message: `expected object, received ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
        });
        return;
      }
      break;
  }

  if (schema.enum !== undefined && !matchesEnumValue(value, schema.enum)) {
    issues.push({
      path,
      rule: "enum",
      message: `value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`,
    });
  }
}

/**
 * Validates MCP tool invocation arguments strictly against the tool's JSON Schema.
 * Throws McpSchemaValidationError with structured issues on any violation.
 */
export function validateJsonSchemaArguments(
  tool: McpToolDefinition,
  args: Record<string, unknown>,
): void {
  const issues: McpSchemaValidationIssue[] = [];
  const { properties, additionalProperties } = tool.inputSchema;
  const requiredKeys = new Set<string>(tool.inputSchema.required ?? []);

  for (const [key, propSchema] of Object.entries(properties)) {
    if (propSchema.required === true) {
      requiredKeys.add(key);
    }
  }

  for (const reqKey of requiredKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(args, reqKey) ||
      args[reqKey] === undefined
    ) {
      issues.push({
        path: `arguments.${reqKey}`,
        rule: "required",
        message: "missing required property",
      });
    }
  }

  for (const [key, value] of Object.entries(args)) {
    const propSchema = properties[key];
    if (!propSchema) {
      if (additionalProperties === false) {
        issues.push({
          path: `arguments.${key}`,
          rule: "additionalProperties",
          message: "unknown property is not allowed",
        });
      }
      continue;
    }

    if (value === undefined) {
      continue;
    }

    validatePropertyValue(key, value, propSchema, issues);
  }

  if (issues.length > 0) {
    throw new McpSchemaValidationError(tool.name, issues);
  }
}

/**
 * HITL approval policy: tools flagged with requiresApproval or riskLevel "privileged"
 * must pause in pending_approval before execution.
 */
export function requiresHitlApproval(tool: McpToolDefinition): boolean {
  return tool.requiresApproval === true || tool.riskLevel === "privileged";
}

export function determineInitialStatus(
  tool: McpToolDefinition,
  simulateDegraded?: boolean,
): McpInvokeStatus {
  if (simulateDegraded) {
    return "degraded_fallback";
  }
  return requiresHitlApproval(tool) ? "pending_approval" : "executed";
}

export interface McpToolExecutionResult {
  executed: boolean;
  degraded: boolean;
  output: Record<string, unknown>;
}

export interface TypedMcpGatewayAdapter {
  executeTool(params: {
    tenantId: string;
    actorId: string;
    tool: McpToolDefinition;
    arguments: Record<string, unknown>;
    simulateDegraded?: boolean;
  }): McpToolExecutionResult;
}

export function createDefaultMcpGatewayAdapter(): TypedMcpGatewayAdapter {
  return {
    executeTool(params): McpToolExecutionResult {
      if (params.simulateDegraded) {
        return {
          executed: false,
          degraded: true,
          output: {
            mode: "degraded_fallback",
            toolName: params.tool.name,
            reason: "MCP downstream unavailable; returned safe fallback",
          },
        };
      }
      return {
        executed: true,
        degraded: false,
        output: {
          mode: "direct",
          toolName: params.tool.name,
          riskLevel: params.tool.riskLevel,
          acceptedArgKeys: Object.keys(params.arguments).sort(),
        },
      };
    },
  };
}
