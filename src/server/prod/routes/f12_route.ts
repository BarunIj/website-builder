import { z } from "zod";
import { websiteBuilderMcpToolInvocationsF12 as table } from "../../../db/prod_schema";
import {
  DrizzleFeatureStateRepository,
  DrizzleUsageLedgerRepository,
  type ProdDb,
} from "../db_repositories";
import { admin, featureHttp } from "../feature_http";
import { HttpError, type FeatureModule } from "../module_registry";
import { TypedMcpServerToolSchemaContractService } from "../../../../api/mcp/typed_mcp_server_tool_schema_contract_service";
import {
  McpApproveRequestSchema,
  type McpToolDefinition,
} from "../../../../api/mcp/typed_mcp_server_tool_schema_contract_schema";
import {
  mintMcpCapabilityToken,
  validateJsonSchemaArguments,
  verifyMcpCapabilityToken,
} from "../../../../api/mcp/typed_mcp_server_tool_schema_contract_adapter";
const tools: Record<string, McpToolDefinition> = {
  add_note: {
    name: "add_note",
    description: "Append an approved workspace note",
    riskLevel: "mutating",
    requiresApproval: true,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", minLength: 1, maxLength: 2048 } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  list_notes: {
    name: "list_notes",
    description: "Read approved workspace notes",
    riskLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
};
const invoke = z
  .object({
    name: z.enum(["add_note", "list_notes"]),
    arguments: z.record(z.string(), z.unknown()),
    capabilityToken: z.string().min(1).max(2048).optional(),
  })
  .strict();
const rpc = z
  .object({
    id: z.union([z.string().max(128), z.number().int()]),
    jsonrpc: z.literal("2.0"),
    method: z.enum(["initialize", "tools/list", "tools/call", "ping"]),
    params: z.unknown().optional(),
  })
  .strict();
const denied = () =>
  new HttpError(403, "CAPABILITY_DENIED", "Valid tool access is required");
export function createF12Module(
  db: ProdDb,
  secret = process.env.MCP_SIGNING_SECRET,
  clock = Date.now,
): FeatureModule {
  const signingSecret = z.string().min(32).parse(secret);
  const store = new DrizzleFeatureStateRepository(db, table);
  const service = new TypedMcpServerToolSchemaContractService(
    store,
    new DrizzleUsageLedgerRepository(db),
    {
      signingSecret,
      nowMs: clock,
      adapter: {
        executeTool({ tool, tenantId, arguments: args, simulateDegraded }) {
          if (simulateDegraded)
            return {
              executed: false,
              degraded: true,
              output: { unavailable: true },
            };
          // Each committed add_note invocation is the note itself. No side effect can precede commit.
          if (tool.name === "add_note")
            return {
              executed: true,
              degraded: false,
              output: { text: args.text },
            };
          const notes = store
            .listByTenant(tenantId)
            .filter((row) => row.status === "executed")
            .flatMap((row) => {
              const payload = JSON.parse(row.payloadJson);
              return payload.tool.name === "add_note"
                ? [{ id: row.id, text: payload.arguments.text }]
                : [];
            });
          return { executed: true, degraded: false, output: { notes } };
        },
      },
    },
  );
  const mod = featureHttp({
    db,
    table,
    prefix: "/api/v2/website_builder/typed-mcp-server-tool-schema-contract",
    createSchema: invoke,
    patchSchema: z
      .object({ expectedVersion: z.number().int().positive() })
      .strict(),
    authorize(principal, input) {
      const tool = tools[input.name];
      try {
        validateJsonSchemaArguments(tool, input.arguments);
      } catch {
        throw new HttpError(
          400,
          "INVALID_ARGUMENTS",
          "Arguments do not match the published tool schema",
        );
      }
      if (input.capabilityToken) {
        try {
          const claims = verifyMcpCapabilityToken({
            token: input.capabilityToken,
            tenantId: principal.tenantId,
            toolName: input.name,
            signingSecret,
            nowMs: clock(),
          });
          if (
            claims.issuedAtMs > clock() ||
            claims.expiresAtMs - claims.issuedAtMs > 300000 ||
            !claims.jti
          )
            throw denied();
        } catch {
          throw denied();
        }
      }
    },
    create(params) {
      const now = clock();
      const { name, arguments: args } = params.input;
      const capabilityToken =
        params.input.capabilityToken ??
        mintMcpCapabilityToken({
          tenantId: params.tenantId,
          toolName: name,
          issuedAtMs: now,
          expiresAtMs: now + 300000,
          signingSecret,
        });
      service.create({
        ...params,
        input: { tool: tools[name], arguments: args, capabilityToken },
      });
    },
    update: (params) => service.update(params),
    remove: (params) => service.softDelete(params),
    view(row) {
      const {
        tool,
        arguments: args,
        approval,
        executionResult,
      } = JSON.parse(row.payloadJson);
      return {
        id: row.id,
        version: row.version,
        status: row.status,
        payload: { tool, arguments: args, approval, executionResult },
      };
    },
    action(request) {
      const { method, path, principal, body } = request;
      const { tenantId, actorId } = principal;
      if (path === "/tools" && method === "GET")
        return { status: 200, body: { tools: Object.values(tools) } };
      const match = /^\/([\w-]{1,128})\/(approve|events)$/.exec(path);
      if (!match) return;
      const [, id, operation] = match;
      const current = service.getById(tenantId, id);
      if (!current)
        throw new HttpError(404, "NOT_FOUND", "Invocation unavailable");
      if (operation === "events" && method === "GET")
        return {
          status: 200,
          stream: true,
          body: service.streamSse(tenantId, id)!,
        };
      if (operation !== "approve" || method !== "POST")
        throw new HttpError(405, "METHOD", "Unsupported operation");
      admin(principal);
      const decision = McpApproveRequestSchema.strict().parse(body);
      if (
        current.status !== "pending_approval" ||
        decision.expectedVersion !== current.version
      )
        throw new HttpError(
          409,
          "INVALID_STATE",
          "This invocation has changed",
        );
      const claims = current.payload.capabilityClaims;
      if (
        decision.decision === "approve" &&
        (!claims ||
          claims.expiresAtMs <= clock() ||
          claims.tenantId !== tenantId ||
          claims.toolName !== current.payload.tool.name)
      )
        throw denied();
      const record = service.decideApproval({
        id,
        actorId,
        tenantId,
        input: decision,
      })!;
      return {
        status: 200,
        body: { id, status: record.status, version: record.version },
      };
    },
  });
  return {
    ...mod,
    async handle(request) {
      if (request.method !== "POST" || request.path !== "/mcp")
        return mod.handle(request);
      if (request.url.search)
        throw new HttpError(400, "BAD_QUERY", "Unexpected query");
      if (
        z
          .object({
            jsonrpc: z.literal("2.0"),
            method: z.literal("notifications/initialized"),
            params: z.object({}).optional(),
          })
          .strict()
          .safeParse(request.body).success
      )
        return { status: 202, body: null };
      const { method, id, params } = rpc.parse(request.body);
      const reply = (result: unknown) => ({
        status: 200,
        body: { jsonrpc: "2.0", id, result },
      });
      if (method === "initialize")
        return reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "workspace", version: "1.0.0" },
        });
      if (method === "ping") return reply({});
      if (method === "tools/list")
        return reply({ tools: Object.values(tools) });
      const response = await mod.handle({ ...request, path: "", body: params });
      return reply({
        content: [{ type: "text", text: JSON.stringify(response.body) }],
      });
    },
  };
}
