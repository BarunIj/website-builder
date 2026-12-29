import { describe, expect, it } from "vitest";
import { websiteBuilderMcpToolInvocationsF12 } from "../../src/db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  OptimisticLockError,
  createProdSqliteDb,
} from "../../src/server/prod/db_repositories";
import {
  McpCapabilityTokenError,
  McpSchemaValidationError,
  mintMcpCapabilityToken,
  validateJsonSchemaArguments,
  verifyMcpCapabilityToken,
} from "./typed_mcp_server_tool_schema_contract_adapter";
import {
  type McpToolDefinition,
  R36_F12_EVENT_TYPE,
} from "./typed_mcp_server_tool_schema_contract_schema";
import {
  McpApprovalStateError,
  TypedMcpServerToolSchemaContractService,
} from "./typed_mcp_server_tool_schema_contract_service";

const TEST_SIGNING_SECRET = "test-r22-mcp-signing-secret-material-9f8e7d6c";

function createHarness() {
  const db = createProdSqliteDb(":memory:");
  const repo = new DrizzleFeatureStateRepository(
    db,
    websiteBuilderMcpToolInvocationsF12,
  );
  const usageLedger = new DrizzleUsageLedgerRepository(db);
  const service = new TypedMcpServerToolSchemaContractService(
    repo,
    usageLedger,
    { signingSecret: TEST_SIGNING_SECRET },
  );
  return { db, repo, usageLedger, service };
}

const strictReadTool: McpToolDefinition = {
  name: "pages.publish_preview",
  description: "Generates a preview deployment descriptor",
  riskLevel: "read_only",
  inputSchema: {
    type: "object",
    properties: {
      siteId: {
        type: "string",
        minLength: 3,
        maxLength: 64,
        pattern: "^[a-z0-9-]+$",
      },
      retries: { type: "integer", minimum: 0, maximum: 5 },
      mode: { type: "string", enum: ["fast", "full"] },
      dryRun: { type: "boolean" },
    },
    required: ["siteId", "mode"],
    additionalProperties: false,
  },
};

const privilegedTool: McpToolDefinition = {
  name: "infra.rotate_signing_keys",
  description: "Rotates tenant signing keys",
  riskLevel: "privileged",
  requiresApproval: true,
  inputSchema: {
    type: "object",
    properties: {
      keyRing: { type: "string", minLength: 2 },
    },
    required: ["keyRing"],
    additionalProperties: false,
  },
};

describe("R36-F12 Typed MCP Server & Tool-Schema Contract", () => {
  describe("strict JSON-Schema parameter validation", () => {
    it("accepts valid arguments", () => {
      expect(() =>
        validateJsonSchemaArguments(strictReadTool, {
          siteId: "atelier-prod-1",
          retries: 2,
          mode: "fast",
          dryRun: true,
        }),
      ).not.toThrow();
    });

    it("rejects missing required field", () => {
      expect(() =>
        validateJsonSchemaArguments(strictReadTool, {
          siteId: "atelier-prod-1",
        }),
      ).toThrow(McpSchemaValidationError);
    });

    it("rejects wrong type and float for integer property", () => {
      try {
        validateJsonSchemaArguments(strictReadTool, {
          siteId: "atelier-prod-1",
          mode: "fast",
          retries: 1.5,
        });
        expect.fail("Expected McpSchemaValidationError");
      } catch (err) {
        expect(err).toBeInstanceOf(McpSchemaValidationError);
        const validationErr = err as McpSchemaValidationError;
        expect(
          validationErr.issues.some(
            (issue) => issue.path === "arguments.retries",
          ),
        ).toBe(true);
      }
    });

    it("rejects enum mismatch", () => {
      try {
        validateJsonSchemaArguments(strictReadTool, {
          siteId: "atelier-prod-1",
          mode: "invalid_mode",
        });
        expect.fail("Expected McpSchemaValidationError");
      } catch (err) {
        expect(err).toBeInstanceOf(McpSchemaValidationError);
        const validationErr = err as McpSchemaValidationError;
        expect(
          validationErr.issues.some((issue) => issue.rule === "enum"),
        ).toBe(true);
      }
    });

    it("rejects unknown key when additionalProperties is false", () => {
      try {
        validateJsonSchemaArguments(strictReadTool, {
          siteId: "atelier-prod-1",
          mode: "full",
          unexpectedKey: "boom",
        });
        expect.fail("Expected McpSchemaValidationError");
      } catch (err) {
        expect(err).toBeInstanceOf(McpSchemaValidationError);
        const validationErr = err as McpSchemaValidationError;
        expect(
          validationErr.issues.some(
            (issue) =>
              issue.path === "arguments.unexpectedKey" &&
              issue.rule === "additionalProperties",
          ),
        ).toBe(true);
      }
    });
  });

  describe("R22 HMAC-SHA256 capability token verification", () => {
    it("mints and verifies a valid capability token", () => {
      const nowMs = Date.now();
      const token = mintMcpCapabilityToken({
        tenantId: "tenant-alpha",
        toolName: strictReadTool.name,
        expiresAtMs: nowMs + 60_000,
        signingSecret: TEST_SIGNING_SECRET,
        issuedAtMs: nowMs,
      });

      const claims = verifyMcpCapabilityToken({
        token,
        tenantId: "tenant-alpha",
        toolName: strictReadTool.name,
        signingSecret: TEST_SIGNING_SECRET,
        nowMs: nowMs + 1_000,
      });

      expect(claims.tenantId).toBe("tenant-alpha");
      expect(claims.toolName).toBe(strictReadTool.name);
    });

    it("rejects tampered token, wrong tenant, wrong tool, and expired token", () => {
      const nowMs = Date.now();
      const token = mintMcpCapabilityToken({
        tenantId: "tenant-alpha",
        toolName: strictReadTool.name,
        expiresAtMs: nowMs + 10_000,
        signingSecret: TEST_SIGNING_SECRET,
        issuedAtMs: nowMs,
      });

      const tampered = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
      expect(() =>
        verifyMcpCapabilityToken({
          token: tampered,
          tenantId: "tenant-alpha",
          toolName: strictReadTool.name,
          signingSecret: TEST_SIGNING_SECRET,
          nowMs,
        }),
      ).toThrow(McpCapabilityTokenError);

      expect(() =>
        verifyMcpCapabilityToken({
          token,
          tenantId: "tenant-beta",
          toolName: strictReadTool.name,
          signingSecret: TEST_SIGNING_SECRET,
          nowMs,
        }),
      ).toThrow(McpCapabilityTokenError);

      expect(() =>
        verifyMcpCapabilityToken({
          token,
          tenantId: "tenant-alpha",
          toolName: privilegedTool.name,
          signingSecret: TEST_SIGNING_SECRET,
          nowMs,
        }),
      ).toThrow(McpCapabilityTokenError);

      expect(() =>
        verifyMcpCapabilityToken({
          token,
          tenantId: "tenant-alpha",
          toolName: strictReadTool.name,
          signingSecret: TEST_SIGNING_SECRET,
          nowMs: nowMs + 20_000,
        }),
      ).toThrow(McpCapabilityTokenError);
    });
  });

  describe("HITL approval state machine", () => {
    it("enters pending_approval for privileged tool, executes on approve, and enforces optimistic locking", () => {
      const { service } = createHarness();
      const created = service.create({
        tenantId: "tenant-1",
        actorId: "actor-1",
        idempotencyKey: "idem-hitl-approve-1",
        input: {
          tool: privilegedTool,
          arguments: { keyRing: "primary-eu" },
        },
      });

      expect(created.record.status).toBe("pending_approval");
      expect(created.record.version).toBe(1);
      expect(created.record.payload.executionResult).toBeNull();

      const approved = service.decideApproval({
        tenantId: "tenant-1",
        actorId: "approver-1",
        id: created.record.id,
        input: {
          expectedVersion: 1,
          decision: "approve",
          reason: "Change ticket CHG-42 approved",
        },
      });

      expect(approved).not.toBeNull();
      expect(approved?.status).toBe("executed");
      expect(approved?.version).toBe(2);
      expect(approved?.payload.executionResult?.executed).toBe(true);
      expect(approved?.event.type).toBe(R36_F12_EVENT_TYPE);

      expect(() =>
        service.decideApproval({
          tenantId: "tenant-1",
          actorId: "approver-2",
          id: created.record.id,
          input: {
            expectedVersion: 1,
            decision: "reject",
            reason: "Stale approval attempt",
          },
        }),
      ).toThrow(McpApprovalStateError);

      expect(() =>
        service.update({
          tenantId: "tenant-1",
          actorId: "approver-2",
          id: created.record.id,
          input: {
            expectedVersion: 1,
            approverNotes: "stale patch",
          },
        }),
      ).toThrow(OptimisticLockError);
    });

    it("rejects a pending_approval invocation and blocks stale expectedVersion", () => {
      const { service } = createHarness();
      const created = service.create({
        tenantId: "tenant-1",
        actorId: "actor-1",
        idempotencyKey: "idem-hitl-reject-1",
        input: {
          tool: privilegedTool,
          arguments: { keyRing: "primary-us" },
        },
      });

      expect(() =>
        service.decideApproval({
          tenantId: "tenant-1",
          actorId: "approver-1",
          id: created.record.id,
          input: {
            expectedVersion: 9,
            decision: "reject",
          },
        }),
      ).toThrow(OptimisticLockError);

      const rejected = service.decideApproval({
        tenantId: "tenant-1",
        actorId: "approver-1",
        id: created.record.id,
        input: {
          expectedVersion: 1,
          decision: "reject",
          reason: "Outside maintenance window",
        },
      });

      expect(rejected?.status).toBe("rejected");
      expect(rejected?.version).toBe(2);
      expect(rejected?.payload.executionResult).toBeNull();
    });
  });

  describe("latency benchmark", () => {
    it("keeps P95 MCP policy proxy overhead under 8ms across 50 invocations", () => {
      const { service } = createHarness();
      const durationsMs: number[] = [];
      const nowMs = Date.now();
      const token = mintMcpCapabilityToken({
        tenantId: "tenant-bench",
        toolName: strictReadTool.name,
        expiresAtMs: nowMs + 60_000,
        signingSecret: TEST_SIGNING_SECRET,
        issuedAtMs: nowMs,
      });

      for (let i = 0; i < 50; i += 1) {
        const start = performance.now();
        const result = service.create({
          tenantId: "tenant-bench",
          actorId: "bench-actor",
          idempotencyKey: `bench-key-${i}`,
          input: {
            tool: strictReadTool,
            arguments: {
              siteId: `site-${i}`,
              retries: i % 3,
              mode: i % 2 === 0 ? "fast" : "full",
            },
            capabilityToken: token,
          },
        });
        durationsMs.push(performance.now() - start);
        expect(result.record.status).toBe("executed");
      }

      const sorted = [...durationsMs].sort((a, b) => a - b);
      const p95Index = Math.ceil(sorted.length * 0.95) - 1;
      const p95Ms = sorted[p95Index];
      expect(p95Ms).toBeLessThan(8);
    });
  });

  describe("degraded fallback & backward-compatible CRUD + SSE", () => {
    it("supports degraded_fallback, list, getById, findOwnerTenantById, update, SSE, and softDelete", () => {
      const { service } = createHarness();

      const degraded = service.create({
        tenantId: "tenant-crud",
        actorId: "actor-crud",
        idempotencyKey: "idem-degraded-1",
        input: {
          tool: strictReadTool,
          arguments: { siteId: "demo-site", mode: "fast" },
          simulateDegraded: true,
        },
      });

      expect(degraded.deduplicated).toBe(false);
      expect(degraded.record.status).toBe("degraded_fallback");
      expect(degraded.record.degraded).toBe(true);

      const deduped = service.create({
        tenantId: "tenant-crud",
        actorId: "actor-crud",
        idempotencyKey: "idem-degraded-1",
        input: {
          tool: strictReadTool,
          arguments: { siteId: "demo-site", mode: "fast" },
          simulateDegraded: true,
        },
      });
      expect(deduped.deduplicated).toBe(true);
      expect(deduped.record.id).toBe(degraded.record.id);

      expect(service.list("tenant-crud")).toHaveLength(1);
      expect(service.getById("tenant-crud", degraded.record.id)?.id).toBe(
        degraded.record.id,
      );
      expect(service.findOwnerTenantById(degraded.record.id)).toBe(
        "tenant-crud",
      );

      const patched = service.update({
        tenantId: "tenant-crud",
        actorId: "actor-crud",
        id: degraded.record.id,
        input: {
          expectedVersion: 1,
          status: "executed",
          approverNotes: "Recovered after retry",
        },
      });
      expect(patched?.status).toBe("executed");
      expect(patched?.version).toBe(2);

      const sse = service.streamSse("tenant-crud", degraded.record.id);
      expect(sse).toContain(`event: ${R36_F12_EVENT_TYPE}`);
      expect(sse).toContain(degraded.record.id);

      expect(
        service.softDelete({
          tenantId: "tenant-crud",
          actorId: "actor-crud",
          id: degraded.record.id,
        }),
      ).toBe(true);
      expect(service.getById("tenant-crud", degraded.record.id)).toBeNull();
    });
  });
});
